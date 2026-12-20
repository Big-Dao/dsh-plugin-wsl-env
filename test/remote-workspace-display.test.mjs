import assert from "node:assert/strict";
import test from "node:test";
import {
  installRemoteWorkspaceDisplay,
  localToRemotePath,
  remoteToLocalPath,
} from "../client/remote-workspace-display.js";
test("remote workspace display paths map placeholder prefix to native WSL path and back", () => {
  /** @type {{localPath:string,remoteCwd:string}} */
  const m = { localPath: "C:\\Users\\you\\.dsh\\remote-workspaces\\0123456789abcdef\\proj", remoteCwd: "/home/you/proj" };
  assert.equal(localToRemotePath(m, m.localPath), "/home/you/proj");
  assert.equal(localToRemotePath(m, m.localPath + "\\src\\index.ts"), "/home/you/proj/src/index.ts");
  assert.equal(remoteToLocalPath(m, "/home/you/proj"), m.localPath);
  assert.equal(remoteToLocalPath(m, "/home/you/proj/src/index.ts"), m.localPath + "\\src\\index.ts");
  assert.equal(localToRemotePath(m, "C:\\other\\folder"), "C:\\other\\folder");
  assert.equal(remoteToLocalPath(m, "/other/path"), "/other/path");
});

test("a resolved remote mapping keeps the wrapped sessions snapshot referentially stable", async () => {
  const placeholder = "C:\\Users\\you\\.dsh\\remote-workspaces\\0123456789abcdef\\proj";
  const remote = "/home/you/proj";
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    JSON.stringify({ sessionId: "s1", localPath: placeholder, remoteCwd: remote }),
    { headers: { "content-type": "application/json" } },
  );
  const snapshot = { byId: { s1: { id: "s1", cwd: placeholder } }, projectionsBySession: {} };
  const sessions = {
    list: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
    },
  };
  const files = {
    stat: async () => ({ ok: true }),
    read: async () => ({ ok: true }),
    readBytes: async () => ({ ok: true }),
    list: async () => ({ ok: true }),
    changes: async function* () {},
  };
  const ctx = {
    get: (/** @type {string} */ name) => (name === "sessions" ? sessions : name === "remote.workspaceFiles" ? files : undefined),
  };
  const restore = installRemoteWorkspaceDisplay(/** @type {any} */ (ctx));
  try {
    sessions.list.getSnapshot();
    /** @type {any} */
    let mapped = sessions.list.getSnapshot();
    for (let attempt = 0; attempt < 20 && mapped.byId.s1.cwd !== remote; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      mapped = sessions.list.getSnapshot();
    }
    assert.equal(mapped.byId.s1.cwd, remote, "the resolved mapping reaches the snapshot");
    assert.equal(
      sessions.list.getSnapshot(),
      mapped,
      "useSyncExternalStore requires the transformed snapshot to be cached, not rebuilt on every read",
    );
  } finally {
    restore();
    globalThis.fetch = previousFetch;
  }
});

test("installed workspaceFiles wrapper returns listing and translates paths", async () => {
  const { installRemoteWorkspaceDisplay } = await import("../client/remote-workspace-display.js");
  const local = "C:\\Users\\you\\.dsh\\remote-workspaces\\0123456789abcdef\\proj";
  const remote = "/home/you/proj";
  const snapshot = { byId: { s1: { cwd: local } }, projectionsBySession: {} };
  const sessions = { list: { getSnapshot: () => snapshot, subscribe: () => () => {} } };
  /** @type {unknown[][]} */
  const calls = [];
  const files = {
    async list(/** @type {string} */ id, /** @type {string} */ p) { calls.push(["list", id, p]); return { path: "", entries: [{ name: "hello.py", type: "file" }], truncated: false }; },
    async stat(/** @type {string} */ _id, /** @type {string} */ p) { calls.push(["stat", p]); return { absolutePath: local + "\\hello.py" }; },
    async read(/** @type {string} */ _id, /** @type {string} */ p) { calls.push(["read", p]); return { absolutePath: local + "\\hello.py", text: "print(1)" }; },
    async readBytes(/** @type {string} */ _id, /** @type {string} */ p) { calls.push(["readBytes", p]); return { absolutePath: local + "\\hello.py", data: new Uint8Array([1]) }; },
    async *changes(/** @type {string} */ _id, /** @type {string} */ p, /** @type {AbortSignal} */ _lifetime) { calls.push(["changes", p]); yield { absolutePath: local + "\\hello.py", version: "v1" }; },
  };
  /** @type {Map<string, unknown>} */
  const services = new Map();
  services.set("sessions", sessions);
  services.set("remote.workspaceFiles", files);
  const providers = new Map([["file", { protocol: "file", async *open(/** @type {string} */ _address, /** @type {unknown} */ _context) { yield { ok: true, value: { absolutePath: local + "\\hello.py", version: "v1" } }; } }]]);
  const originalProvider = providers.get("file");
  services.set("resources", { providers });
  const previous = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async () => ({ ok: true, json: async () => ({ sessionId: "s1", localPath: local, remoteCwd: remote }) }));
  const undo = installRemoteWorkspaceDisplay(/** @type {any} */ ({ get: (/** @type {string} */ name) => services.get(name) }));
  try {
    sessions.list.getSnapshot();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(sessions.list.getSnapshot().byId.s1.cwd, remote);
    const listing = await files.list("s1", remote);
    assert.deepEqual(listing.entries, [{ name: "hello.py", type: "file" }]);
    const stat = await files.stat("s1", remote + "/hello.py");
    assert.equal(stat.absolutePath, remote + "/hello.py");
    assert.equal((await files.read("s1", remote + "/hello.py")).absolutePath, remote + "/hello.py");
    const bytes = await files.readBytes("s1", remote + "/hello.py");
    assert.equal(bytes.absolutePath, remote + "/hello.py");
    assert.deepEqual([...bytes.data], [1]);
    const frames = [];
    for await (const frame of files.changes("s1", remote + "/hello.py", new AbortController().signal)) frames.push(frame);
    assert.deepEqual(frames, [{ absolutePath: remote + "/hello.py", version: "v1" }]);
    assert.deepEqual(calls, [["list", "s1", local], ["stat", local + "\\hello.py"], ["read", local + "\\hello.py"], ["readBytes", local + "\\hello.py"], ["changes", local + "\\hello.py"]]);
    const metadata = [];
    const provider = providers.get("file"); assert.ok(provider !== undefined);
    for await (const frame of provider.open("dsh-resource://file/session/s1/hello.py", {})) metadata.push(frame);
    assert.deepEqual(metadata, [{ ok: true, value: { absolutePath: remote + "/hello.py", version: "v1" } }]);
  } finally { undo(); globalThis.fetch = previous; }
  assert.equal(providers.get("file"), originalProvider, "disposal restores the original file resource provider");
});
