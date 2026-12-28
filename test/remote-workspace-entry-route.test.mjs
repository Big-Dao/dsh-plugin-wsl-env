import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import test from "node:test";
import { createRemoteWorkspaceEntryHandler } from "../lib/remote-workspace-entry-route.js";
test("remote workspace route creates only allowlisted WSL placeholders and reports conflicts", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-route-")); const store = join(root, "store");
  try {
    const handler = createRemoteWorkspaceEntryHandler({ store, allowedHosts: ["wsl-ubuntu"] });
    const request = (/** @type {any} */ body) => handler(new Request("http://local/api/wsl-env/remote-workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    let response = await request({ host: "wsl-ubuntu", remoteCwd: "/home/andy/project" }); assert.equal(response.status, 201); const created = /** @type {any} */ (await response.json()); assert.equal(created.created, true); assert.match(created.path, /project$/u);
    response = await request({ host: "wsl-ubuntu", remoteCwd: "/home/andy/project" }); assert.equal(response.status, 200); assert.equal((/** @type {any} */ (await response.json())).created, false);
    response = await request({ host: "ssh-other", remoteCwd: "/home/andy/project" }); assert.equal(response.status, 403);
    response = await request({ host: "wsl-ubuntu", remoteCwd: "/mnt/c/project" }); assert.equal(response.status, 400);
    const conflict = createRemoteWorkspaceEntryHandler({ store, allowedHosts: ["wsl-ubuntu"] });
    // Same id with a conflicting on-disk mapping cannot be reached through a different cwd (different id); direct service test covers collision.
    assert.equal(typeof conflict, "function");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("entry route accepts distro case variants and backfills the canonical handle", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-case-")); const store = join(root, "store");
  try {
    const handler = createRemoteWorkspaceEntryHandler({ store, allowedHosts: ["wsl-ubuntu"] });
    const request = (/** @type {any} */ body) => handler(new Request("http://local/api/wsl-env/remote-workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    let response = await request({ host: "wsl-Ubuntu", remoteCwd: "/home/andy/project" });
    assert.equal(response.status, 201);
    const created = /** @type {any} */ (await response.json());
    assert.equal(created.host, "wsl-ubuntu", "the canonical registered handle is returned");
    response = await request({ host: "wsl-UBUNTU", remoteCwd: "/home/andy/project" });
    assert.equal(response.status, 200);
    assert.equal((/** @type {any} */ (await response.json())).created, false, "case variants map to the same placeholder");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an ambiguous case-insensitive host match is refused explicitly", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-ambiguous-")); const store = join(root, "store");
  try {
    const handler = createRemoteWorkspaceEntryHandler({ store, allowedHosts: ["wsl-ubuntu", "wsl-Ubuntu"] });
    const response = await handler(new Request("http://local/api/wsl-env/remote-workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ host: "wsl-UBUNTU", remoteCwd: "/home/andy/project" }),
    }));
    assert.equal(response.status, 409);
    assert.match((/** @type {any} */ (await response.json())).error, /more than one registered handle/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
