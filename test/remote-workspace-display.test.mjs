import assert from "node:assert/strict";
import test from "node:test";
import {
  installRemoteWorkspaceDisplay,
  localToRemotePath,
  remoteToWindowsPath,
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

test("remoteToWindowsPath builds the host UNC spelling for a displayed WSL path", () => {
  const m = { localPath: "C:\\placeholder", remoteCwd: "/home/you/proj", host: "wsl-ubuntu" };
  assert.equal(remoteToWindowsPath(m, "/home/you/proj"), "\\\\wsl.localhost\\ubuntu\\home\\you\\proj");
  assert.equal(remoteToWindowsPath(m, "/home/you/proj/src/index.ts"), "\\\\wsl.localhost\\ubuntu\\home\\you\\proj\\src\\index.ts");
  assert.equal(remoteToWindowsPath({ ...m, distro: "Ubuntu-24.04" }, "/home/you/proj"), "\\\\wsl.localhost\\Ubuntu-24.04\\home\\you\\proj");
  assert.equal(remoteToWindowsPath(m, "/home/you/proj-other/file.ts"), undefined);
  assert.equal(remoteToWindowsPath(m, "C:\\placeholder"), undefined);
  assert.equal(remoteToWindowsPath({ localPath: m.localPath, remoteCwd: m.remoteCwd }, m.remoteCwd), undefined);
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
    get: (/** @type {string} */ name) => (name === "sessions" ? sessions : name === "remote:workspaceFiles" ? files : undefined),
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
  services.set("remote:workspaceFiles", files);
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
    assert.equal(/** @type {Record<string, any>} */ (sessions.list.getSnapshot().byId.s1).localPath, local);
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

test("a resolved remote mapping shows the native path in the workspace snapshot and wakes its subscribers", async () => {
  const placeholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
  const remote = "/home/you/proj";
  const previousFetch = globalThis.fetch;
  /** @type {unknown[]} */
  const requests = [];
  globalThis.fetch = /** @type {typeof fetch} */ (async (/** @type {string | URL | Request} */ _url, /** @type {RequestInit | undefined} */ init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return new Response(JSON.stringify({ sessionId: body.sessionId, localPath: body.localPath, remoteCwd: remote, host: "wsl-ubuntu" }), {
      headers: { "content-type": "application/json" },
    });
  });
  const rawWorkspace = {
    phase: "ready",
    items: [{ workspaceId: "w1", path: placeholder, title: "proj", sessionIds: [], createdAt: "2026-01-01T00:00:00.000Z" }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  };
  let notifications = 0;
  const workspaces = {
    list: {
      getSnapshot: () => rawWorkspace,
      subscribe: (/** @type {() => void} */ _listener) => () => {},
    },
  };
  const sessions = { list: { getSnapshot: () => ({ byId: {}, projectionsBySession: {} }), subscribe: () => () => {} } };
  const files = {};
  const ctx = {
    get: (/** @type {string} */ name) => (name === "sessions" ? sessions : name === "remote:workspaceFiles" ? files : name === "workspaces" ? workspaces : undefined),
  };
  const restore = installRemoteWorkspaceDisplay(/** @type {any} */ (ctx));
  try {
    const first = workspaces.list.getSnapshot();
    const firstItem = first.items[0];
    assert.ok(firstItem !== undefined);
    assert.equal(firstItem.path, placeholder, "before resolution the raw placeholder remains");
    workspaces.list.subscribe(() => { notifications += 1; });
    /** @type {any} */
    let mapped = workspaces.list.getSnapshot();
    for (let attempt = 0; attempt < 20 && mapped.items[0].path !== remote; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      mapped = workspaces.list.getSnapshot();
    }
    assert.equal(mapped.items[0].path, remote, "the workspace hover path becomes the native WSL cwd");
    assert.equal(mapped.items[0].localPath, placeholder, "the original placeholder path survives for exact workspace reuse");
    assert.equal(mapped.items[0].remoteHost, "wsl-ubuntu", "the resolving execution host survives for cross-distro matching");
    assert.equal(mapped.items[0].title, "proj", "other workspace fields survive");
    assert.equal(workspaces.list.getSnapshot(), mapped, "the wrapped workspace snapshot stays referentially stable");
    assert.ok(notifications > 0, "mapping resolution wakes workspace subscribers");
    assert.deepEqual(requests, [{ sessionId: "workspace:w1", localPath: placeholder }]);
  } finally {
    restore();
    globalThis.fetch = previousFetch;
  }
});

test("official open-in-app requests receive a host-resolvable UNC path for a displayed WSL directory", async () => {
  const placeholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
  const remote = "/home/you/proj";
  const previousFetch = globalThis.fetch;
  /** @type {Array<{ url: string, body?: string }>} */
  const calls = [];
  globalThis.fetch = /** @type {typeof fetch} */ (async (/** @type {string | URL | Request} */ input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    if (url === "open-in-app/open") return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    const request = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ sessionId: request.sessionId, localPath: request.localPath, host: "wsl-ubuntu", remoteCwd: remote }), {
      headers: { "content-type": "application/json" },
    });
  });
  const snapshot = { byId: { s1: { cwd: placeholder } }, projectionsBySession: {} };
  const sessions = { list: { getSnapshot: () => snapshot, subscribe: () => () => {} } };
  const files = {};
  const restore = installRemoteWorkspaceDisplay(/** @type {any} */ ({ get: (/** @type {string} */ name) => name === "sessions" ? sessions : name === "remote:workspaceFiles" ? files : undefined }));
  try {
    sessions.list.getSnapshot();
    /** @type {any} */
    let mapped = sessions.list.getSnapshot();
    for (let attempt = 0; attempt < 20 && mapped.byId.s1.cwd !== remote; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      mapped = sessions.list.getSnapshot();
    }
    assert.equal(mapped.byId.s1.cwd, remote);
    await globalThis.fetch("open-in-app/open", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app: "vscode", path: remote + "/src" }),
    });
    await globalThis.fetch("open-in-app/open", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app: "vscode", path: "/home/you/other" }),
    });
    const openCalls = calls.filter((call) => call.url === "open-in-app/open");
    assert.equal(JSON.parse(openCalls[0]?.body ?? "{}").path, "\\\\wsl.localhost\\ubuntu\\home\\you\\proj\\src");
    assert.equal(JSON.parse(openCalls[1]?.body ?? "{}").path, "/home/you/other", "unmapped paths pass through");
  } finally {
    restore();
    globalThis.fetch = previousFetch;
  }
});

test("desktopFiles file actions receive the UNC path for a displayed WSL file", async () => {
  const placeholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
  const remote = "/home/you/proj";
  const previousFetch = globalThis.fetch;
  globalThis.fetch = /** @type {typeof fetch} */ (async (/** @type {string | URL | Request} */ input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "/api/wsl-env/remote-workspaces/resolve") {
      const request = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ sessionId: request.sessionId, localPath: request.localPath, host: "wsl-ubuntu", remoteCwd: remote }), {
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true }));
  });
  const snapshot = { byId: { s1: { cwd: placeholder } }, projectionsBySession: {} };
  const sessions = { list: { getSnapshot: () => snapshot, subscribe: () => () => {} } };
  const files = {};
  /** @type {unknown[][]} */
  const calls = [];
  const desktopFiles = {
    async open(/** @type {Record<string, unknown>} */ request) { calls.push(["open", request]); return { ok: true }; },
    async applications(/** @type {Record<string, unknown>} */ request, /** @type {AbortSignal | undefined} */ _signal) { calls.push(["applications", request]); return { ok: true, value: [] }; },
  };
  const ctx = {
    get: (/** @type {string} */ name) => name === "sessions" ? sessions
      : name === "remote:workspaceFiles" ? files
        : name === "remote:desktopFiles" ? desktopFiles : undefined,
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
    assert.equal(mapped.byId.s1.cwd, remote);
    await desktopFiles.open({ path: remote + "/src/index.ts", action: "reveal" });
    await desktopFiles.applications({ path: remote + "/README.md" }, undefined);
    await desktopFiles.open({ path: "C:\\Windows\\notepad.exe" });
    assert.deepEqual(calls[0], ["open", { path: "\\\\wsl.localhost\\ubuntu\\home\\you\\proj\\src\\index.ts", action: "reveal" }]);
    assert.deepEqual(calls[1], ["applications", { path: "\\\\wsl.localhost\\ubuntu\\home\\you\\proj\\README.md" }]);
    assert.deepEqual(calls[2], ["open", { path: "C:\\Windows\\notepad.exe" }], "non-remote paths pass through");
  } finally {
    restore();
    globalThis.fetch = previousFetch;
  }
});

test("0.4.0-alpha.2 WorkspaceLocation, search, baseFile, envelopes, and hostId passthrough", async () => {
  const local = "C:\\Users\\you\\.dsh\\remote-workspaces\\0123456789abcdef\\proj";
  const remote = "/home/you/proj";
  const snapshot = { byId: { s1: { cwd: local } }, projectionsBySession: {} };
  const sessions = { list: { getSnapshot: () => snapshot, subscribe: () => () => {} } };
  /** @type {unknown[][]} */
  const calls = [];
  let resolveCalls = 0;
  const files = {
    async list(/** @type {string} */ id, /** @type {any} */ loc) { calls.push(["list", id, loc]); return { ok: true, value: { path: local + "\\src" } }; },
    async stat(/** @type {string} */ _id, /** @type {any} */ loc) { calls.push(["stat", loc]); return { ok: true, value: { absolutePath: local + "\\hello.py", path: local + "\\hello.py" } }; },
    async read(/** @type {string} */ _id, /** @type {any} */ loc) { calls.push(["read", loc]); return { ok: true, value: { absolutePath: local + "\\hello.py" } }; },
    async readBytes(/** @type {string} */ _id, /** @type {any} */ loc, /** @type {any} */ opts) { calls.push(["readBytes", loc, opts]); return { ok: true, value: { absolutePath: local + "\\img.png" } }; },
    async search(/** @type {string} */ _id, /** @type {any} */ loc, /** @type {string} */ q) { calls.push(["search", loc, q]); return { ok: true, value: { path: local + "\\src" } }; },
    async *changes(/** @type {string} */ _id, /** @type {any} */ loc, /** @type {AbortSignal} */ _lifetime) {
      calls.push(["changes", loc]);
      yield { kind: "change", change: { path: local + "\\hello.py", absolutePath: local + "\\hello.py" } };
    },
  };
  const providers = new Map([["file", {
    protocol: "file",
    async *open(/** @type {string} */ address, /** @type {unknown} */ _context) {
      yield { ok: true, value: { absolutePath: address.includes("host=") ? remote + "/hello.py" : local + "\\hello.py" } };
    },
  }]]);
  /** @type {Map<string, unknown>} */
  const services = new Map();
  services.set("sessions", sessions);
  services.set("remote:workspaceFiles", files);
  services.set("resources", { providers });
  const previous = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async () => {
    resolveCalls += 1;
    return { ok: true, json: async () => ({ sessionId: "s1", localPath: local, remoteCwd: remote }) };
  });
  const undo = installRemoteWorkspaceDisplay(/** @type {any} */ ({ get: (/** @type {string} */ name) => services.get(name) }));
  try {
    const provider = providers.get("file");
    assert.ok(provider !== undefined);

    // Explicit hostId calls bypass /resolve and rewriting completely.
    const hostLoc = { path: remote + "/hello.py", hostId: "wsl-ubuntu" };
    await files.stat("s1", hostLoc);
    await files.read("s1", hostLoc);
    await files.readBytes("s1", hostLoc, { baseFile: remote + "/README.md" });
    await files.list("s1", hostLoc);
    await files.search("s1", hostLoc, "hello");
    const hostFrames = [];
    for await (const frame of files.changes("s1", hostLoc, new AbortController().signal)) hostFrames.push(frame);
    const hostMeta = [];
    for await (const frame of provider.open("dsh-resource://file/session/s1/hello.py?host=wsl-ubuntu", {})) hostMeta.push(frame);
    assert.equal(resolveCalls, 0, "explicit hostId and ?host= skip /resolve");
    assert.deepEqual(hostMeta, [{ ok: true, value: { absolutePath: remote + "/hello.py" } }]);
    assert.deepEqual(calls.slice(0, 6), [
      ["stat", hostLoc],
      ["read", hostLoc],
      ["readBytes", hostLoc, { baseFile: remote + "/README.md" }],
      ["list", "s1", hostLoc],
      ["search", hostLoc, "hello"],
      ["changes", hostLoc],
    ]);

    // Local WorkspaceLocation (no hostId) translates path/baseFile and unwraps envelopes.
    calls.length = 0;
    const listRes = await files.list("s1", { path: remote + "/src" });
    assert.deepEqual(listRes, { ok: true, value: { path: remote + "/src" } });
    const statRes = await files.stat("s1", { path: remote + "/hello.py" });
    assert.deepEqual(statRes, { ok: true, value: { absolutePath: remote + "/hello.py", path: remote + "/hello.py" } });
    const bytesRes = await files.readBytes("s1", { path: "" }, { baseFile: remote + "/README.md" });
    assert.deepEqual(bytesRes, { ok: true, value: { absolutePath: remote + "/img.png" } });
    const searchRes = await files.search("s1", { path: remote + "/src" }, "hello");
    assert.deepEqual(searchRes, { ok: true, value: { path: remote + "/src" } });
    const localFrames = [];
    for await (const frame of files.changes("s1", { path: remote + "/hello.py" }, new AbortController().signal)) localFrames.push(frame);
    assert.deepEqual(localFrames, [{ kind: "change", change: { path: remote + "/hello.py", absolutePath: remote + "/hello.py" } }]);
    assert.deepEqual(calls, [
      ["list", "s1", { path: local + "\\src" }],
      ["stat", { path: local + "\\hello.py" }],
      ["readBytes", { path: "" }, { baseFile: local + "\\README.md" }],
      ["search", { path: local + "\\src" }, "hello"],
      ["changes", { path: local + "\\hello.py" }],
    ]);
    assert.equal(resolveCalls, 1);
  } finally {
    undo();
    globalThis.fetch = previous;
  }
});
