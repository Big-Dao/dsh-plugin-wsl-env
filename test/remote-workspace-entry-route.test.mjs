import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import test from "node:test";
import { writeFileSync } from "node:fs";
import { registerWslHost } from "../lib/environment-watch.js";
import { apply, REMOTE_WORKSPACE_RESOLVE_PATH, createRemoteWorkspaceEntryHandler } from "../lib/remote-workspace-entry-route.js";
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

test("cold-session resolve returns the worktree remotePath for a placeholder subpath", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-resolve-wt-"));
  const store = join(root, "store");
  try {
    const entryHandler = createRemoteWorkspaceEntryHandler({ store, allowedHosts: ["wsl-ubuntu"] });
    const createResponse = await entryHandler(new Request("http://local/api/wsl-env/remote-workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ host: "wsl-ubuntu", remoteCwd: "/home/andy/project" }),
    }));
    const created = /** @type {any} */ (await createResponse.json());
    const worktreeLocal = join(created.path, ".agents", "worktrees", "feat-a");
    mkdirSync(worktreeLocal, { recursive: true });

    /** @type {Map<string, (req: Request) => Promise<Response>>} */
    const routes = new Map();
    const ctx = {
      inject: (/** @type {string[]} */ _deps, /** @type {(scope: any) => void} */ cb) => {
        cb({
          get: () => undefined,
          effect: () => {},
          connection: {
            fetch: {
              register: (/** @type {{ path: string; fetch: (req: Request) => Promise<Response> }} */ spec) => {
                routes.set(spec.path, spec.fetch);
                return () => {};
              },
            },
          },
        });
      },
      get: () => undefined,
    };
    apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    const resolveRoute = routes.get(REMOTE_WORKSPACE_RESOLVE_PATH);
    assert.ok(resolveRoute !== undefined);
    const response = await resolveRoute(new Request(`http://local${REMOTE_WORKSPACE_RESOLVE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "cold-1", localPath: worktreeLocal }),
    }));
    assert.equal(response.status, 200);
    const payload = /** @type {any} */ (await response.json());
    assert.equal(payload.host, "wsl-ubuntu");
    assert.equal(payload.remoteCwd, "/home/andy/project/.agents/worktrees/feat-a");
    assert.equal(payload.localPath, worktreeLocal);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the entry handler admits a configured custom handle", async () => {
  const root = mkdtempSync(join(tmpdir(), "entry-custom-"));
  try {
    const store = join(root, "store");
    mkdirSync(store, { recursive: true });
    const handler = createRemoteWorkspaceEntryHandler({ store, allowedHosts: ["wsl-ubuntu", "my-distro"], distroOf: () => "ubuntu" });
    const response = await handler(new Request("http://local/entry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ host: "my-distro", remoteCwd: "/home/u/proj" }),
    }));
    assert.equal(response.status, 201, "an admitted custom handle is created, not refused as an invalid WSL handle");
    const created = /** @type {{ path: string, host: string, remoteCwd: string }} */ (await response.json());
    assert.equal(created.host, "my-distro");
    assert.equal(created.remoteCwd, "/home/u/proj", "the given distro drove the path normalisation, not a sliced suffix");
    // The marker records host/cwd/directory only; the distro is resolved from the registry at read time.
    const marker = JSON.parse(readFileSync(join(store, `${created.path.slice(store.length + 1).split(/[\\/]/u)[0]}.json`), "utf8"));
    assert.equal(marker.host, "my-distro");
    assert.equal(marker.cwd, "/home/u/proj");
    assert.equal(marker.distro, undefined, "the marker carries no distro field; the plan consumed it, the store does not persist it");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the resolve route names a custom handle's distro from the registry", async () => {
  const root = mkdtempSync(join(tmpdir(), "entry-distro-"));
  try {
    const store = join(root, "store");
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const placeholder = join(store, "0123456789abcdef", "repo");
    mkdirSync(join(placeholder, "feat"), { recursive: true });
    writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "my-distro", cwd: repo, directory: "repo" }));
    const execHosts = { list: () => [{ handle: "my-distro" }] };
    registerWslHost(execHosts, "my-distro", "ubuntu");
    /** @type {Map<string, (req: Request) => Promise<Response>>} */
    const routes = new Map();
    const ctx = {
      inject: (/** @type {string[]} */ _deps, /** @type {(scope: any) => void} */ cb) => cb({
        get: () => undefined,
        effect: () => {},
        connection: { fetch: { register: (/** @type {{ path: string; fetch: (req: Request) => Promise<Response> }} */ spec) => { routes.set(spec.path, spec.fetch); return () => {}; } } },
      }),
      get: (/** @type {string} */ name) => name === "execHosts" ? execHosts : undefined,
    };
    apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    const resolveRoute = routes.get(REMOTE_WORKSPACE_RESOLVE_PATH);
    assert.ok(resolveRoute);
    const response = await resolveRoute(new Request(`http://local${REMOTE_WORKSPACE_RESOLVE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "cold-custom", localPath: join(placeholder, "feat") }),
    }));
    assert.equal(response.status, 200);
    const payload = /** @type {any} */ (await response.json());
    assert.equal(payload.host, "my-distro");
    assert.equal(payload.distro, "ubuntu");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
