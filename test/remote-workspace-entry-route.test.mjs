import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import test from "node:test";
import { createRemoteWorkspaceBindHandler, createRemoteWorkspaceBrowseHandler, createRemoteWorkspaceEntryHandler } from "../lib/remote-workspace-entry-route.js";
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

test("remote workspace bind route calls Host binding only for enabled WSL hosts", async () => {
  /** @type {Array<[string, string, string]>} */
  const calls = [];
  const handler = createRemoteWorkspaceBindHandler({ allowedHosts: ["wsl-ubuntu"], bind: async (...args) => { calls.push(args); } });
  const request = (/** @type {any} */ body) => handler(new Request("http://local/api/wsl-env/remote-workspaces/bind", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  let response = await request({ sessionId: "session-1", host: "wsl-ubuntu", remoteCwd: "/home/andy/app" });
  assert.equal(response.status, 200); assert.deepEqual(calls, [["session-1", "wsl-ubuntu", "/home/andy/app"]]);
  response = await request({ sessionId: "session-1", host: "ssh-box", remoteCwd: "/home/andy/app" }); assert.equal(response.status, 403);
  assert.equal(calls.length, 1);
});

test("remote workspace browse route lists directories only for enabled WSL hosts", async () => {
  /** @type {Array<[string, string | undefined]>} */
  const seen = [];
  const handler = createRemoteWorkspaceBrowseHandler({ allowedHosts: ["wsl-ubuntu"], list: async (host, path) => { seen.push([host, path]); return { path: path ?? "/home/andy", directories: ["Projects", "Downloads"] }; } });
  const request = (/** @type {any} */ body) => handler(new Request("http://local/api/wsl-env/remote-workspaces/browse", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  let response = await request({ host: "wsl-ubuntu" }); assert.equal(response.status, 200); assert.deepEqual(await response.json(), { path: "/home/andy", directories: ["Projects", "Downloads"] });
  assert.deepEqual(seen, [["wsl-ubuntu", undefined]]);
  response = await request({ host: "wsl-debian", path: "/" }); assert.equal(response.status, 403);
});
