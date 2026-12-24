/** @file Tests for the remote-workspace run_code fail-closed guard. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply, remoteRunCodeDenial } from "../lib/run-code-guard.js";

test("run_code is denied only for remote workspace placeholders", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-run-code-guard-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-test", cwd: "/home/u/project", directory: "project" }));
  try {
    const config = { remoteWorkspaceStore: store };
    for (const tool of ["run_code", "lsp", "document_convert", "document_recalculate", "load_workspace_dependencies"]) {
      assert.match(remoteRunCodeDenial(config, tool, placeholder) ?? "", new RegExp(`${tool} is disabled for remote WSL workspace`, "u"));
    }
    assert.equal(remoteRunCodeDenial(config, "read", placeholder), undefined);
    assert.equal(remoteRunCodeDenial(config, "present", placeholder), undefined);
    assert.equal(remoteRunCodeDenial(config, "document_render", placeholder), undefined);
    assert.equal(remoteRunCodeDenial(config, "present", root), undefined);
    assert.equal(remoteRunCodeDenial(config, "run_code", root), undefined);
    assert.equal(remoteRunCodeDenial({ remoteWorkspaceStore: "" }, "run_code", placeholder), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-execute hook returns deny for Host-only tools on remote sessions only", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-run-code-hook-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-test", cwd: "/home/u/project", directory: "project" }));
  try {
    /** @type {Function | undefined} */
    let hook;
    apply(/** @type {any} */ ({ on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; } }), { remoteWorkspaceStore: store });
    if (hook === undefined) throw new Error("pre-execute hook was not registered");
    const call = (/** @type {string} */ name, /** @type {string} */ cwd) => ({ name, agent: { session: { header: { cwd } } } });
    let forwarded = 0;
    const next = async () => { forwarded += 1; return { kind: "allow" }; };
    assert.equal((await hook(call("present", placeholder), next)).kind, "allow");
    assert.equal((await hook(call("lsp", placeholder), next)).kind, "deny");
    assert.equal((await hook(call("document_render", placeholder), next)).kind, "allow");
    assert.equal((await hook(call("document_convert", placeholder), next)).kind, "deny");
    assert.equal((await hook(call("load_workspace_dependencies", placeholder), next)).kind, "deny");
    assert.equal((await hook(call("read", placeholder), next)).kind, "allow");
    assert.equal((await hook(call("present", root), next)).kind, "allow");
    assert.equal(forwarded, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a placeholder whose marker cannot be read fails closed instead of throwing", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-run-code-marker-"));
  const store = join(root, "store");
  const broken = join(store, "0123456789abcdef", "project");
  mkdirSync(broken, { recursive: true });
  try {
    const config = { remoteWorkspaceStore: store };
    const reason = remoteRunCodeDenial(config, "run_code", broken);
    assert.match(reason ?? "", /run_code is disabled for remote WSL workspace/u);
    assert.match(reason ?? "", /marker could not be read/u, "the marker failure is named, not thrown");
    assert.equal(remoteRunCodeDenial(config, "read", broken), undefined, "non-Host-only tools are unaffected");

    /** @type {Function | undefined} */
    let hook;
    apply(/** @type {any} */ ({ on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; } }), config);
    if (hook === undefined) throw new Error("pre-execute hook was not registered");
    const response = await hook({ name: "run_code", agent: { session: { header: { cwd: broken } } } }, async () => ({ kind: "allow" }));
    assert.equal(response.kind, "deny", "the hook denies instead of rejecting a broken marker");
    assert.match(response.reason, /marker could not be read/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-execute checks workingDirectory.host and local bindings in addition to the header cwd", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-run-code-host-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project" }));
  const sessions = {
    remote: { id: "remote" },
    local: { id: "local" },
    moved: { id: "moved" },
  };
  /** @type {Function | undefined} */
  let hook;
  const ctx = {
    on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; },
    get: (/** @type {string} */ name) => name === "workingDirectory" ? {
      host: (/** @type {{ id?: string }} */ session) => session.id === "remote" ? { id: "wsl-ubuntu", cwd: "/home/u/project" } : undefined,
      get: (/** @type {{ id?: string }} */ session) => session.id === "moved" ? placeholder : "C:\\Users\\you\\proj",
    } : undefined,
  };
  try {
    apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    if (hook === undefined) throw new Error("pre-execute hook was not registered");
    const call = (/** @type {string} */ name, /** @type {{ id?: string }} */ session) => ({
      name,
      agent: { session: { header: { cwd: "C:\\Users\\you\\proj" }, ...session } },
    });
    const next = async () => ({ kind: "allow" });
    const remote = await hook(call("run_code", sessions.remote), next);
    assert.equal(remote.kind, "deny", "a WSL execution-host binding denies even when the header cwd looks local");
    assert.match(remote.reason, /wsl-ubuntu/u);
    assert.equal((await hook(call("read", sessions.remote), next)).kind, "allow");
    assert.equal((await hook(call("run_code", sessions.local), next)).kind, "allow", "a Host session stays allowed");
    const moved = await hook(call("run_code", sessions.moved), next);
    assert.equal(moved.kind, "deny", "a placeholder in workingDirectory.get is also covered");
    assert.match(moved.reason, /run_code is disabled for remote WSL workspace/u);

    const failing = {
      on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; },
      get: () => ({ host: () => { throw new Error("directory service unavailable"); } }),
    };
    apply(/** @type {any} */ (failing), { remoteWorkspaceStore: store });
    if (hook === undefined) throw new Error("pre-execute hook was not registered");
    const denied = await hook(call("run_code", sessions.local), next);
    assert.equal(denied.kind, "deny", "an unreadable binding fails closed for Host-only tools");
    assert.match(denied.reason, /binding could not be read/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("present and document_render are promoted to host: independent and denied on non-WSL hosts", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-run-code-bridge-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project" }));
  /** @type {any[]} */
  const registered = [];
  /** @type {any[]} */
  const included = [];
  const tools = {
    register(/** @type {any} */ tool) { registered.push(tool); return () => {}; },
    include(/** @type {any} */ registry) { included.push(registry); return () => {}; },
  };
  /** @type {Function | undefined} */
  let hook;
  const ctx = {
    inject: (/** @type {readonly string[]} */ deps, /** @type {(scope: any) => void} */ cb) => { if (deps.includes("tools")) cb({ get: (/** @type {string} */ name) => name === "tools" ? tools : undefined }); },
    effect: () => {},
    on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; },
    get: (/** @type {string} */ name) => name === "workingDirectory" ? {
      host: (/** @type {{ id?: string }} */ session) => session.id === "ssh" ? { id: "ssh-build", cwd: "/srv/app" } : { id: "wsl-ubuntu", cwd: "/home/u/project" },
    } : undefined,
  };
  try {
    apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    const presentTool = { name: "present", execute: () => "ok" };
    const renderTool = { name: "document_render", execute: () => "ok" };
    const bashTool = { name: "bash", host: "bound", execute: () => "ok" };
    tools.register(presentTool);
    tools.register(presentTool);
    assert.equal(registered[0].host, "independent");
    assert.equal(registered[0], registered[1], "WeakMap preserves tool object identity");

    tools.include({
      get: (/** @type {string} */ name) => name === "document_render" ? renderTool : undefined,
      getAll: () => [renderTool, bashTool],
    });
    const incRender = included[0].get("document_render");
    assert.equal(incRender.host, "independent");
    assert.equal(incRender, included[0].getAll()[0]);
    assert.equal(included[0].getAll()[1], bashTool, "already-bound tools pass through untouched");

    assert.ok(hook !== undefined);
    const next = async () => ({ kind: "allow" });
    assert.equal((await hook({ name: "present", agent: { session: { id: "wsl", header: { cwd: placeholder } } } }, next)).kind, "allow");
    assert.equal((await hook({ name: "document_render", agent: { session: { id: "wsl", header: { cwd: placeholder } } } }, next)).kind, "allow");
    const sshPresent = await hook({ name: "present", agent: { session: { id: "ssh", header: { cwd: "C:\\proj" } } } }, next);
    assert.equal(sshPresent.kind, "deny");
    assert.match(sshPresent.reason, /ssh-build/u);
    const sshRender = await hook({ name: "document_render", agent: { session: { id: "ssh", header: { cwd: "C:\\proj" } } } }, next);
    assert.equal(sshRender.kind, "deny");
    assert.match(sshRender.reason, /ssh-build/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("terminal tools are promoted, terminal_open rewrites POSIX cwd, and openForAgent prefers wsl shell", async () => {
  const { WSL_BRIDGED_TERMINAL_TOOLS } = await import("../lib/run-code-guard.js");
  const root = mkdtempSync(join(tmpdir(), "wsl-term-bridge-"));
  const store = join(root, "workspaces");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project" }));
  /** @type {any[]} */
  const registered = [];
  /** @type {any[]} */
  const openCalls = [];
  const tools = {
    register(/** @type {any} */ tool) { registered.push(tool); return () => {}; },
    include() { return () => {}; },
  };
  const controller = {
    openForAgent(/** @type {any} */ agent, /** @type {any} */ request) {
      openCalls.push({ id: agent?.session?.id, preferredShells: request?.preferredShells });
      return "opened";
    },
  };
  /** @type {Function | undefined} */
  let hook;
  const ctx = {
    inject: (/** @type {readonly string[]} */ deps, /** @type {(scope: any) => void} */ cb) => {
      if (deps.includes("tools")) cb({ get: (/** @type {string} */ name) => name === "tools" ? tools : undefined });
      if (deps.includes("terminalController")) cb({
        get: (/** @type {string} */ name) => name === "terminalController" ? controller : undefined,
        effect: () => {},
      });
    },
    effect: () => {},
    on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; },
    get: (/** @type {string} */ name) => {
      if (name === "workingDirectory") return {
        host: (/** @type {{ id?: string }} */ session) => session.id === "ssh"
          ? { id: "ssh-build", cwd: "/srv/app" }
          : session.id === "win"
            ? undefined
            : { id: "wsl-ubuntu", cwd: "/home/u/project" },
      };
      if (name === "execHosts") return { list: () => [{ handle: "wsl-ubuntu", displayName: "Ubuntu" }] };
      return undefined;
    },
  };
  try {
    apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    const seenArgs = /** @type {any[]} */ ([]);
    for (const toolName of WSL_BRIDGED_TERMINAL_TOOLS) {
      tools.register({
        name: toolName,
        execute: (/** @type {any} */ args) => {
          seenArgs.push([toolName, args]);
          return args;
        },
      });
    }
    assert.equal(registered.length, 8);
    for (const tool of registered) assert.equal(tool.host, "independent", `${tool.name} must be independent`);

    const openTool = registered.find((tool) => tool.name === "terminal_open");
    const execWsl = { agent: { session: { id: "wsl", header: { cwd: placeholder } } } };
    openTool.execute({ type: "shell", cwd: "/home/u/project/sub/dir" }, execWsl);
    openTool.execute({ type: "shell", cwd: "/tmp" }, execWsl);
    openTool.execute({ type: "shell", cwd: "relative/dir" }, execWsl);
    assert.deepEqual(seenArgs, [
      ["terminal_open", { type: "shell", cwd: "sub/dir" }],
      ["terminal_open", { type: "shell", cwd: "\\\\wsl.localhost\\Ubuntu\\tmp" }],
      ["terminal_open", { type: "shell", cwd: "relative/dir" }],
    ]);

    assert.ok(hook !== undefined);
    const next = async () => ({ kind: "allow" });
    for (const toolName of WSL_BRIDGED_TERMINAL_TOOLS) {
      assert.equal((await hook({ name: toolName, agent: execWsl.agent }, next)).kind, "allow");
      const denied = /** @type {{ kind?: string }} */ (await hook({ name: toolName, agent: { session: { id: "ssh", header: { cwd: "C:\\proj" } } } }, next));
      assert.equal(denied.kind, "deny", `${toolName} must stay denied on ssh-*`);
    }

    controller.openForAgent({ session: { id: "unc", header: { cwd: "\\\\wsl.localhost\\Ubuntu\\home\\u\\p" } } }, { preferredShells: ["pwsh"] });
    controller.openForAgent({ session: { id: "wsl", header: { cwd: placeholder } } }, { preferredShells: ["pwsh", "powershell"] });
    controller.openForAgent({ session: { id: "win", header: { cwd: "C:\\Users\\you\\proj" } } }, { preferredShells: ["pwsh"] });
    controller.openForAgent({ session: { id: "ssh", header: { cwd: "C:\\Users\\you\\proj" } } }, { preferredShells: ["pwsh"] });
    assert.deepEqual(openCalls, [
      { id: "unc", preferredShells: ["wsl"] },
      { id: "wsl", preferredShells: ["wsl"] },
      { id: "win", preferredShells: ["pwsh"] },
      { id: "ssh", preferredShells: ["pwsh"] },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
