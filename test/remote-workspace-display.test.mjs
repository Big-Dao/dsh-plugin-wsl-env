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
  const m = { localPath: "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj", remoteCwd: "/home/you/proj" };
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
  const placeholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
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
  const local = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
  const remote = "/home/you/proj";
  const snapshot = { byId: { s1: { cwd: local } }, projectionsBySession: {} };
  const sessions = { list: { getSnapshot: () => snapshot, subscribe: () => () => {} } };
  /** @type {unknown[][]} */
  const calls = [];
  const files = {
    async list(/** @type {string} */ id, /** @type {{ path: string }} */ p) { calls.push(["list", id, p]); return { path: "", entries: [{ name: "hello.py", type: "file" }], truncated: false }; },
    async stat(/** @type {string} */ _id, /** @type {{ path: string }} */ p) { calls.push(["stat", p]); return { absolutePath: local + "\\hello.py" }; },
    async read(/** @type {string} */ _id, /** @type {{ path: string }} */ p) { calls.push(["read", p]); return { absolutePath: local + "\\hello.py", text: "print(1)" }; },
    async readBytes(/** @type {string} */ _id, /** @type {{ path: string }} */ p) { calls.push(["readBytes", p]); return { absolutePath: local + "\\hello.py", data: new Uint8Array([1]) }; },
    async writeBytes(/** @type {string} */ _id, /** @type {{ path: string }} */ p, /** @type {Uint8Array} */ data, /** @type {unknown} */ options) { calls.push(["writeBytes", p, options]); return { ok: true, value: { absolutePath: local + "\\hello.py", version: "v2", bytes: data.length } }; },
    async *changes(/** @type {string} */ _id, /** @type {{ path: string }} */ p, /** @type {AbortSignal} */ _lifetime) { calls.push(["changes", p]); yield { absolutePath: local + "\\hello.py", version: "v1" }; },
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
    const listing = await files.list("s1", { path: remote });
    assert.deepEqual(listing.entries, [{ name: "hello.py", type: "file" }]);
    const stat = await files.stat("s1", { path: remote + "/hello.py" });
    assert.equal(stat.absolutePath, remote + "/hello.py");
    assert.equal((await files.read("s1", { path: remote + "/hello.py" })).absolutePath, remote + "/hello.py");
    const bytes = await files.readBytes("s1", { path: remote + "/hello.py" });
    assert.equal(bytes.absolutePath, remote + "/hello.py");
    assert.deepEqual([...bytes.data], [1]);
    const written = await /** @type {any} */ (files).writeBytes("s1", { path: remote + "/hello.py" }, new Uint8Array([97, 98]), { kind: "replace", baseVersion: "v1" });
    assert.deepEqual(written, { ok: true, value: { absolutePath: remote + "/hello.py", version: "v2", bytes: 2 } });
    const frames = [];
    for await (const frame of files.changes("s1", { path: remote + "/hello.py" }, new AbortController().signal)) frames.push(frame);
    assert.deepEqual(frames, [{ absolutePath: remote + "/hello.py", version: "v1" }]);
    assert.deepEqual(calls, [
      ["list", "s1", { path: local }],
      ["stat", { path: local + "\\hello.py" }],
      ["read", { path: local + "\\hello.py" }],
      ["readBytes", { path: local + "\\hello.py" }],
      ["writeBytes", { path: local + "\\hello.py" }, { kind: "replace", baseVersion: "v1" }],
      ["changes", { path: local + "\\hello.py" }],
    ]);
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
  const local = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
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

test("0.4.0 workspaces.environments, checkResources, unavailableDirectories, and updateEnvironment stay in POSIX coordinates", async () => {
  const local = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
  const remote = "/home/you/proj";
  const otherWin = "C:\\other\\missing";
  const sessionSnap = { byId: { s1: { cwd: local } }, projectionsBySession: {} };
  const sessions = { list: { getSnapshot: () => sessionSnap, subscribe: () => () => {} } };
  let envSnap = [{ environmentId: "e1", resources: [{ kind: "dir", path: local }] }];
  let unavailSnap = new Set([remote]);
  /** @type {Set<() => void>} */
  const envListeners = new Set();
  /** @type {Set<() => void>} */
  const unavailListeners = new Set();
  /** @type {unknown[]} */
  const checked = [];
  /** @type {unknown[]} */
  const updatedCalls = [];
  const workspaces = {
    list: { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} },
    environments: {
      getSnapshot: () => envSnap,
      subscribe: (/** @type {() => void} */ fn) => { envListeners.add(fn); return () => envListeners.delete(fn); },
    },
    unavailableDirectories: {
      getSnapshot: () => unavailSnap,
      subscribe: (/** @type {() => void} */ fn) => { unavailListeners.add(fn); return () => unavailListeners.delete(fn); },
    },
    async checkResources(/** @type {unknown} */ resources) {
      checked.push(resources);
      return true;
    },
    async updateEnvironment(/** @type {string} */ environmentId, /** @type {unknown} */ resources, /** @type {unknown} */ options) {
      updatedCalls.push(options === undefined ? { environmentId, resources } : { environmentId, resources, options });
      return { environmentId, resources };
    },
    async insideInstallationDirectory(/** @type {string} */ path) {
      checked.push(["inside", path]);
      return path === local;
    },
  };
  const origEnvGet = workspaces.environments.getSnapshot;
  const origUnavailGet = workspaces.unavailableDirectories.getSnapshot;
  const origCheck = workspaces.checkResources;
  const origUpdate = workspaces.updateEnvironment;
  const files = { stat: async (/** @type {string} */ _sessionId, /** @type {unknown} */ _target) => ({ ok: true }) };
  const prevFetch = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ _url, /** @type {any} */ init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    return new Response(JSON.stringify({ sessionId: body.sessionId, localPath: local, remoteCwd: remote, host: "wsl-ubuntu" }), {
      headers: { "content-type": "application/json" },
    });
  });
  let envNotified = 0;
  let unavailNotified = 0;
  const undo = installRemoteWorkspaceDisplay(/** @type {any} */ ({
    get: (/** @type {string} */ name) => name === "sessions" ? sessions : name === "remote:workspaceFiles" ? files : name === "workspaces" ? workspaces : undefined,
  }));
  const unsubEnv = workspaces.environments.subscribe(() => { envNotified += 1; });
  const unsubUnavail = workspaces.unavailableDirectories.subscribe(() => { unavailNotified += 1; });
  try {
    // Trigger initial async resolve via sessions + environments snapshots, and call checkResources while in flight.
    sessions.list.getSnapshot();
    workspaces.environments.getSnapshot();
    const checkPromise = workspaces.checkResources([{ kind: "dir", path: remote }, { kind: "dir", path: otherWin }]);
    await checkPromise;
    assert.deepEqual(checked, [[{ kind: "dir", path: local }, { kind: "dir", path: otherWin }]]);
    assert.ok(envNotified >= 1 && unavailNotified >= 1, "mapping resolution wakes both environment and unavailable subscribers");

    // Environments snapshot translates placeholder -> POSIX (deduplicating with session cwd) and is referentially stable.
    const mappedEnvs = workspaces.environments.getSnapshot();
    assert.deepEqual(mappedEnvs, [{ environmentId: "e1", resources: [{ kind: "dir", path: remote }] }]);
    assert.equal(workspaces.environments.getSnapshot(), mappedEnvs, "cached environments snapshot keeps identity");
    assert.equal(workspaces.environments.getSnapshot()[0]?.resources[0]?.path, sessions.list.getSnapshot().byId.s1.cwd);

    // Pre-mapping stale POSIX entry is dropped when placeholder itself is healthy.
    const staleDropped = workspaces.unavailableDirectories.getSnapshot();
    assert.equal(staleDropped.size, 0);
    assert.equal(workspaces.unavailableDirectories.getSnapshot(), staleDropped, "cached unavailable set keeps identity");

    // Unavailable placeholder maps to POSIX while ordinary Windows missing path stays intact.
    unavailSnap = new Set([local.toLowerCase(), otherWin]);
    const mappedUnavail = workspaces.unavailableDirectories.getSnapshot();
    assert.deepEqual([...mappedUnavail].sort(), [otherWin, remote].sort());

    // updateEnvironment round-trips POSIX -> placeholder -> POSIX and forwards extra args.
    const updated = await workspaces.updateEnvironment("e1", [{ kind: "dir", path: remote }, { kind: "dir", path: `${remote}/extra` }], { acceptInstallationDirectory: true });
    assert.deepEqual(updatedCalls, [{
      environmentId: "e1",
      resources: [{ kind: "dir", path: local }, { kind: "dir", path: `${local}\\extra` }],
      options: { acceptInstallationDirectory: true },
    }]);
    assert.deepEqual(updated, {
      environmentId: "e1",
      resources: [{ kind: "dir", path: remote }, { kind: "dir", path: `${remote}/extra` }],
    });
    assert.equal(await workspaces.insideInstallationDirectory(remote), true);
    assert.deepEqual(checked.at(-1), ["inside", local]);
  } finally {
    unsubEnv();
    unsubUnavail();
    undo();
    globalThis.fetch = prevFetch;
  }
  assert.equal(workspaces.environments.getSnapshot, origEnvGet);
  assert.equal(workspaces.unavailableDirectories.getSnapshot, origUnavailGet);
  assert.equal(workspaces.checkResources, origCheck);
  assert.equal(workspaces.updateEnvironment, origUpdate);
});

test("Gate A: resolving 60 workspaces, 60 envs, and 120 sessions sharing 15 placeholders deduplicates fetches and keeps workspaces.list stable", async () => {
  const placeholderFor = (/** @type {number} */ i) =>
    `C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\${i.toString(16).padStart(16, "0")}\\proj-${i}`;
  const remoteFor = (/** @type {number} */ i) => `/home/you/proj-${i}`;
  /** @type {Array<{ workspaceId: string, path: string, defaultEnvironmentId: string, sessionIds: string[] }>} */
  const wsItems = [];
  /** @type {Array<{ environmentId: string, resources: Array<{ kind: string, path: string }> }>} */
  const envItems = [];
  /** @type {Record<string, { id: string, cwd: string }>} */
  const sessById = {};
  for (let i = 0; i < 60; i += 1) {
    const rootIdx = i % 15;
    const p = placeholderFor(rootIdx);
    wsItems.push({ workspaceId: `w-${i}`, path: p, defaultEnvironmentId: `e-${i}`, sessionIds: [`s-${i}`, `s-${i + 60}`] });
    envItems.push({ environmentId: `e-${i}`, resources: [{ kind: "dir", path: p }] });
  }
  for (let s = 0; s < 120; s += 1) {
    const rootIdx = s % 15;
    sessById[`s-${s}`] = { id: `s-${s}`, cwd: placeholderFor(rootIdx) };
  }
  const wsSnapshot = { items: wsItems, phase: "ready", state: "idle", archivedSessionIds: [], pinnedSessionIds: [] };
  const sessSnapshot = { byId: sessById, projectionsBySession: {} };
  /** @type {Set<() => void>} */
  const wsListeners = new Set();
  /** @type {Set<() => void>} */
  const sessListeners = new Set();
  const workspaces = {
    list: {
      listeners: wsListeners,
      getSnapshot: () => wsSnapshot,
      subscribe: (/** @type {() => void} */ fn) => { wsListeners.add(fn); return () => wsListeners.delete(fn); },
    },
    environments: {
      getSnapshot: () => envItems,
      subscribe: (/** @type {() => void} */ fn) => { wsListeners.add(fn); return () => wsListeners.delete(fn); },
    },
    unavailableDirectories: {
      getSnapshot: () => new Set(),
      subscribe: () => () => {},
    },
  };
  const sessions = {
    list: {
      getSnapshot: () => sessSnapshot,
      subscribe: (/** @type {() => void} */ fn) => { sessListeners.add(fn); return () => sessListeners.delete(fn); },
    },
  };
  const files = { stat: async (/** @type {string} */ _sessionId, /** @type {unknown} */ _target) => ({ ok: true }) };
  /** @type {Array<{ sessionId: string, localPath?: string }>} */
  const requested = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ _url, /** @type {any} */ init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    requested.push(body);
    const match = /proj-(\d+)$/u.exec(String(body.localPath ?? ""));
    const rootIdx = match ? Number(match[1]) : 0;
    const isSession = String(body.sessionId).startsWith("s-");
    // Resolve workspace roots first, then sessions in staggered ticks so we
    // prove session resolves never bump workspaces.list after roots settle.
    const suffix = Number(String(body.sessionId).slice(2));
    const delay = isSession ? 25 + (Number.isFinite(suffix) ? suffix % 8 : 0) : (rootIdx % 4) * 2;
    await new Promise((resolve) => setTimeout(resolve, delay));
    return new Response(JSON.stringify({
      sessionId: body.sessionId,
      localPath: body.localPath ?? placeholderFor(rootIdx),
      host: "wsl-ubuntu",
      remoteCwd: remoteFor(rootIdx),
    }), { headers: { "content-type": "application/json" } });
  });
  let wsNotifies = 0;
  let postRootWsNotifies = 0;
  let rootsReady = false;
  /** @type {any} */
  let stableWsSnap;
  /** @type {any[]} */
  let stableWsItems;
  const undo = installRemoteWorkspaceDisplay(/** @type {any} */ ({
    get: (/** @type {string} */ name) => name === "sessions" ? sessions : name === "remote:workspaceFiles" ? files : name === "workspaces" ? workspaces : undefined,
  }));
  const unsubWs = workspaces.list.subscribe(() => {
    wsNotifies += 1;
    if (rootsReady) postRootWsNotifies += 1;
  });
  try {
    workspaces.list.getSnapshot();
    workspaces.environments.getSnapshot();
    // Wait for all 15 unique placeholder roots to resolve before kicking off the 120 sessions.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const snap = workspaces.list.getSnapshot();
      if (snap.items.every((item) => item.path.startsWith("/home/you/proj-"))) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    stableWsSnap = workspaces.list.getSnapshot();
    stableWsItems = stableWsSnap.items;
    assert.ok(stableWsItems.every((item) => item.path.startsWith("/home/you/proj-")));
    assert.ok(wsNotifies <= 15, `expected coalesced workspace notifications <= 15, got ${wsNotifies}`);

    const placeholderFetches = requested.filter((r) => r.sessionId.startsWith("workspace:") || r.sessionId.startsWith("env:"));
    assert.equal(
      placeholderFetches.length,
      15,
      `expected exactly 15 deduplicated workspace/env fetches (got ${placeholderFetches.length})`,
    );

    rootsReady = true;
    const preSessionFetches = requested.length;
    sessions.list.getSnapshot();
    const settledSessions = sessions.list.getSnapshot();
    assert.ok(Object.values(settledSessions.byId).every((row) => row.cwd.startsWith("/home/you/proj-")));
    assert.equal(requested.length, preSessionFetches, "120 sessions sharing resolved placeholder roots fire 0 extra fetches");
    await files.stat("s-extra", { path: "/home/you/proj-0/README.md" });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(requested.filter((r) => r.sessionId === "s-extra").length, 1, "unmapped session without a placeholder hint resolves once");
    assert.equal(postRootWsNotifies, 0, "resolving sessions for known roots must emit 0 workspace notifications");
    assert.equal(workspaces.list.getSnapshot(), stableWsSnap, "workspaces.list snapshot stays === across session resolves");
    assert.equal(workspaces.list.getSnapshot().items, stableWsItems, "workspaces.list.items stays === across session resolves");
  } finally {
    unsubWs();
    undo();
    globalThis.fetch = prevFetch;
  }
});

test("Gate B: pre-subscribed ui-session-panel mirrors wake and align environments/unavailableDirectories with POSIX cwd", async () => {
  const local = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
  const remote = "/home/you/proj";
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {Set<() => void>} */
  const unavailableListeners = new Set();
  /** @type {Array<{ environmentId: string, resources: Array<{ kind: string, path: string }> }>} */
  const envSnap = [{ environmentId: "e1", resources: [{ kind: "dir", path: local }] }];
  const unavailSnap = new Set([remote]);
  const model = {
    listeners,
    unavailableListeners,
    getSnapshot: () => ({ items: [{ workspaceId: "w1", path: local, defaultEnvironmentId: "e1", sessionIds: ["s1"] }], phase: "ready", state: "idle", archivedSessionIds: [], pinnedSessionIds: [] }),
    subscribe: (/** @type {() => void} */ fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const workspaces = {
    list: model,
    environments: {
      getSnapshot: () => envSnap,
      subscribe: (/** @type {() => void} */ fn) => model.subscribe(fn),
    },
    unavailableDirectories: {
      getSnapshot: () => unavailSnap,
      subscribe: (/** @type {() => void} */ fn) => { unavailableListeners.add(fn); return () => unavailableListeners.delete(fn); },
    },
  };
  const sessions = {
    list: {
      getSnapshot: () => ({ byId: { s1: { id: "s1", cwd: local } }, projectionsBySession: {} }),
      subscribe: () => () => {},
    },
  };
  const files = { stat: async (/** @type {string} */ _sessionId, /** @type {unknown} */ _target) => ({ ok: true }) };
  // Mirror ui-session-panel subscribing BEFORE installRemoteWorkspaceDisplay runs.
  /** @type {unknown} */
  let mirroredEnvs = workspaces.environments.getSnapshot();
  /** @type {ReadonlySet<string>} */
  let mirroredUnavail = workspaces.unavailableDirectories.getSnapshot();
  let envMirrorTicks = 0;
  let unavailMirrorTicks = 0;
  const offEnv = workspaces.environments.subscribe(() => {
    envMirrorTicks += 1;
    mirroredEnvs = workspaces.environments.getSnapshot();
  });
  const offUnavail = workspaces.unavailableDirectories.subscribe(() => {
    unavailMirrorTicks += 1;
    mirroredUnavail = workspaces.unavailableDirectories.getSnapshot();
  });
  const prevFetch = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ _url, /** @type {any} */ init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    return new Response(JSON.stringify({ sessionId: body.sessionId, localPath: local, remoteCwd: remote, host: "wsl-ubuntu" }), {
      headers: { "content-type": "application/json" },
    });
  });
  const undo = installRemoteWorkspaceDisplay(/** @type {any} */ ({
    get: (/** @type {string} */ name) => name === "sessions" ? sessions : name === "remote:workspaceFiles" ? files : name === "workspaces" ? workspaces : undefined,
  }));
  try {
    sessions.list.getSnapshot();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (envMirrorTicks > 0 && unavailMirrorTicks > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(envMirrorTicks >= 1, "pre-subscribed environments mirror is woken on resolution");
    assert.ok(unavailMirrorTicks >= 1, "pre-subscribed unavailableDirectories mirror is woken on resolution");
    const sessionCwd = sessions.list.getSnapshot().byId.s1.cwd;
    assert.equal(sessionCwd, remote);
    const envs = /** @type {Array<{ environmentId: string, resources: Array<{ kind: string, path: string }> }>} */ (mirroredEnvs);
    assert.equal(envs[0]?.resources[0]?.path, sessionCwd, "mirrored environment path equals displayed session cwd (no +1 ghost folder)");
    assert.equal(mirroredUnavail.size, 0, "stale POSIX unavailable entry is cleared in the pre-subscribed mirror");
  } finally {
    offEnv();
    offUnavail();
    undo();
    globalThis.fetch = prevFetch;
  }
});

test("optional remote:officeKit.render maps placeholder paths (including lazy inject) and preserves Blob and hostId", async () => {
  const local = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
  const remote = "/home/you/proj";
  const pdfBlob = new Blob(["%PDF-1.4"], { type: "application/pdf" });
  const rawBlob = new Blob(["raw"], { type: "application/octet-stream" });
  /** @type {Array<[string, unknown, unknown]>} */
  const renderCalls = [];
  const sessions = { list: { getSnapshot: () => ({ byId: { s1: { cwd: local } }, projectionsBySession: {} }), subscribe: () => () => {} } };
  const files = {
    async stat() { return { ok: true }; },
    async readBytes(/** @type {string} */ _sessionId, /** @type {unknown} */ _location) { return { ok: true, value: { absolutePath: `${local}\\a.bin`, data: rawBlob } }; },
  };
  const officeKit = {
    async render(/** @type {string} */ sessionId, /** @type {any} */ location, /** @type {unknown} */ priority) {
      renderCalls.push([sessionId, location, priority]);
      return { ok: true, value: { absolutePath: location.hostId ? location.path : `${local}\\doc.docx`, data: pdfBlob } };
    },
  };
  const origRender = officeKit.render;
  /** @type {Array<() => void>} */
  const scopeCleanups = [];
  /** @type {((scope: any) => void) | undefined} */
  let lazyCallback;
  let injectedDisposed = false;
  /** @type {Map<string, any>} */
  const services = new Map();
  services.set("sessions", sessions);
  services.set("remote:workspaceFiles", files);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async () => new Response(JSON.stringify({ sessionId: "s1", localPath: local, remoteCwd: remote }), {
    headers: { "content-type": "application/json" },
  }));
  const ctx = {
    get: (/** @type {string} */ name) => services.get(name),
    inject: (/** @type {string[]} */ deps, /** @type {(scope: any) => void} */ cb) => {
      if (deps.includes("remote:officeKit")) lazyCallback = cb;
      return { dispose: () => { injectedDisposed = true; for (const fn of scopeCleanups.splice(0)) fn(); } };
    },
  };
  const undo = installRemoteWorkspaceDisplay(/** @type {any} */ (ctx));
  try {
    assert.ok(lazyCallback !== undefined, "lazy remote:officeKit inject registered when service mounts later");
    services.set("remote:officeKit", officeKit);
    lazyCallback({
      get: (/** @type {string} */ name) => services.get(name),
      effect: (/** @type {() => (() => void)} */ fn) => { const d = fn(); if (typeof d === "function") scopeCleanups.push(d); },
    });

    const hostLoc = { path: `${remote}/doc.docx`, hostId: "wsl-ubuntu" };
    const hostRes = await officeKit.render("s1", hostLoc, "foreground");
    assert.equal(hostRes.value.data, pdfBlob);
    assert.deepEqual(renderCalls[0], ["s1", hostLoc, "foreground"]);

    const localRes = await officeKit.render("s1", { path: `${remote}/doc.docx` }, "background");
    assert.equal(localRes.value.absolutePath, `${remote}/doc.docx`);
    assert.equal(localRes.value.data, pdfBlob, "Blob payload survives mapping untouched");
    assert.deepEqual(renderCalls[1], ["s1", { path: `${local}\\doc.docx` }, "background"]);

    const bytesRes = await files.readBytes("s1", { path: `${remote}/a.bin` });
    assert.equal(bytesRes.value.absolutePath, `${remote}/a.bin`);
    assert.equal(bytesRes.value.data, rawBlob, "readBytes Blob payload survives mapping untouched");
  } finally {
    undo();
    globalThis.fetch = prevFetch;
  }
  assert.equal(injectedDisposed, true, "disposing adapter tears down lazy officeKit inject");
  assert.equal(officeKit.render, origRender, "lazy officeKit render wrapper is restored on dispose");
});

test("optional remote:officePreview.open maps placeholder paths (including lazy inject) and preserves hostId and view identity", async () => {
  const local = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
  const remote = "/home/you/proj";
  /** @type {Array<[string, unknown]>} */
  const openCalls = [];
  const sessions = { list: { getSnapshot: () => ({ byId: { s1: { cwd: local } }, projectionsBySession: {} }), subscribe: () => () => {} } };
  const files = { async stat() { return { ok: true }; } };
  const officePreview = {
    async *open(/** @type {string} */ sessionId, /** @type {any} */ request) {
      openCalls.push([sessionId, request]);
      yield { kind: "stage", stage: "document" };
      yield { kind: "opened", document: { documentId: "d1" } };
    },
  };
  const origOpen = officePreview.open;
  /** @type {Array<() => void>} */
  const scopeCleanups = [];
  /** @type {((scope: any) => void) | undefined} */
  let lazyCallback;
  let injectedDisposed = false;
  /** @type {Map<string, any>} */
  const services = new Map();
  services.set("sessions", sessions);
  services.set("remote:workspaceFiles", files);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async () => new Response(JSON.stringify({ sessionId: "s1", localPath: local, remoteCwd: remote }), {
    headers: { "content-type": "application/json" },
  }));
  const ctx = {
    get: (/** @type {string} */ name) => services.get(name),
    inject: (/** @type {string[]} */ deps, /** @type {(scope: any) => void} */ cb) => {
      if (deps.includes("remote:officePreview")) {
        lazyCallback = cb;
        return { dispose: () => { injectedDisposed = true; for (const fn of scopeCleanups.splice(0)) fn(); } };
      }
      return { dispose: () => {} };
    },
  };
  const collect = async (/** @type {AsyncIterable<any>} */ stream) => {
    /** @type {any[]} */
    const frames = [];
    for await (const frame of stream) frames.push(frame);
    return frames;
  };
  const undo = installRemoteWorkspaceDisplay(/** @type {any} */ (ctx));
  try {
    assert.ok(lazyCallback !== undefined, "lazy remote:officePreview inject registered when service mounts later");
    services.set("remote:officePreview", officePreview);
    lazyCallback({
      get: (/** @type {string} */ name) => services.get(name),
      effect: (/** @type {() => (() => void)} */ fn) => { const d = fn(); if (typeof d === "function") scopeCleanups.push(d); },
    });

    const hostReq = { address: "dsh-resource://file/session/s1/doc.docx?host=wsl-ubuntu", owner: "tab-1", revision: 3, hostId: "wsl-ubuntu", path: `${remote}/doc.docx` };
    assert.deepEqual(await collect(officePreview.open("s1", hostReq)), [
      { kind: "stage", stage: "document" },
      { kind: "opened", document: { documentId: "d1" } },
    ]);
    assert.deepEqual(openCalls[0], ["s1", hostReq]);

    const localReq = { address: "dsh-resource://file/session/s1/doc.docx", owner: "tab-2", revision: 4, path: `${remote}/doc.docx` };
    assert.deepEqual(await collect(officePreview.open("s1", localReq)), [
      { kind: "stage", stage: "document" },
      { kind: "opened", document: { documentId: "d1" } },
    ]);
    assert.deepEqual(openCalls[1], ["s1", { ...localReq, path: `${local}\\doc.docx` }]);

    const unmappedReq = { address: "dsh-resource://file/session/s-none/plain.docx", owner: "tab-3", revision: 1, path: "C:\\plain.docx" };
    assert.deepEqual(await collect(officePreview.open("s-none", unmappedReq)), [
      { kind: "stage", stage: "document" },
      { kind: "opened", document: { documentId: "d1" } },
    ]);
    assert.deepEqual(openCalls[2], ["s-none", unmappedReq]);
  } finally {
    undo();
    globalThis.fetch = prevFetch;
  }
  assert.equal(injectedDisposed, true, "disposing adapter tears down lazy officePreview inject");
  assert.equal(officePreview.open, origOpen, "lazy officePreview open wrapper is restored on dispose");
});
