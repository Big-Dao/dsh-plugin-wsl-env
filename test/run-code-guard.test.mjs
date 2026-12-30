/** @file Tests for the remote-workspace run_code fail-closed guard. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import { defineTool, ToolsService } from "@deepseek-ai/dsh-tools";
import { apply, promoteToolDefinition, remoteRunCodeDenial } from "../lib/run-code-guard.js";
import { markWslPtcRuntimeActive } from "../lib/ptc-wsl-bridge.js";
import { registerWslHost } from "../lib/environment-watch.js";
import { isWslHost } from "../lib/wsl-hosts.js";

test("run_code is denied only for remote workspace placeholders", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-run-code-guard-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-test", cwd: "/home/u/project", directory: "project" }));
  try {
    const config = { remoteWorkspaceStore: store };
    for (const tool of ["run_code", "load_workspace_dependencies"]) {
      assert.match(remoteRunCodeDenial(config, tool, placeholder) ?? "", new RegExp(`${tool} is disabled for remote WSL workspace`, "u"));
    }
    assert.equal(remoteRunCodeDenial(config, "lsp", placeholder), undefined, "lsp is bridged through the isolated WSL LSP group");
    assert.equal(remoteRunCodeDenial(config, "document_convert", placeholder), undefined, "document_convert is bridged on WSL hosts");
    assert.equal(remoteRunCodeDenial(config, "document_recalculate", placeholder), undefined, "document_recalculate is bridged on WSL hosts");
    assert.match(remoteRunCodeDenial(config, "document_unknown", placeholder) ?? "", /document_unknown is disabled for remote WSL workspace/u);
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
    assert.equal((await hook(call("lsp", placeholder), next)).kind, "allow");
    assert.equal((await hook(call("document_render", placeholder), next)).kind, "allow");
    assert.equal((await hook(call("document_convert", placeholder), next)).kind, "allow");
    assert.equal((await hook(call("document_recalculate", placeholder), next)).kind, "allow");
    assert.equal((await hook(call("document_unknown", placeholder), next)).kind, "deny");
    assert.equal((await hook(call("load_workspace_dependencies", placeholder), next)).kind, "deny");
    assert.equal((await hook(call("read", placeholder), next)).kind, "allow");
    assert.equal((await hook(call("present", root), next)).kind, "allow");
    assert.equal(forwarded, 7);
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

test("timeline tools are promoted on WSL, step back for native host defs, and terminal_open promotion is idempotent", async () => {
  const { WSL_BRIDGED_TIMELINE_TOOLS } = await import("../lib/run-code-guard.js");
  const root = mkdtempSync(join(tmpdir(), "wsl-timeline-bridge-"));
  const store = join(root, "workspaces");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project" }));
  /** @type {any[]} */
  const registered = [];
  const tools = {
    register(/** @type {any} */ tool) { registered.push(tool); return () => {}; },
    include() { return () => {}; },
  };
  /** @type {Function | undefined} */
  let hook;
  const ctx = {
    inject: (/** @type {readonly string[]} */ deps, /** @type {(scope: any) => void} */ cb) => {
      if (deps.includes("tools")) cb({ get: (/** @type {string} */ name) => name === "tools" ? tools : undefined });
    },
    effect: () => {},
    on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; },
    get: (/** @type {string} */ name) => name === "workingDirectory" ? {
      host: (/** @type {{ id?: string }} */ session) => session.id === "ssh"
        ? { id: "ssh-build", cwd: "/srv/app" }
        : { id: "wsl-ubuntu", cwd: "/home/u/project" },
    } : undefined,
  };
  try {
    apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    assert.deepEqual([...WSL_BRIDGED_TIMELINE_TOOLS].sort(), [
      "timeline_pull",
      "timeline_read",
      "timeline_reply",
      "timeline_tasks",
      "timeline_tree",
    ]);
    for (const toolName of WSL_BRIDGED_TIMELINE_TOOLS) {
      const def = { name: toolName, execute: () => "ok" };
      tools.register(def);
      tools.register(def);
    }
    assert.equal(registered.length, 10);
    for (let i = 0; i < registered.length; i += 2) {
      assert.equal(registered[i].host, "independent");
      assert.equal(registered[i], registered[i + 1], "WeakMap preserves timeline tool identity");
    }

    assert.ok(hook !== undefined);
    const next = async () => ({ kind: "allow" });
    const wslAgent = { session: { id: "wsl", header: { cwd: placeholder } } };
    const sshAgent = { session: { id: "ssh", header: { cwd: "C:\\proj" } } };
    for (let i = 0; i < registered.length; i += 2) {
      const promotedDef = registered[i];
      assert.equal((await hook({ name: promotedDef.name, definition: promotedDef, agent: wslAgent }, next)).kind, "allow");
      const sshPromoted = /** @type {{ kind?: string, reason?: string }} */ (await hook({ name: promotedDef.name, definition: promotedDef, agent: sshAgent }, next));
      assert.equal(sshPromoted.kind, "deny", `${promotedDef.name} promoted by guard stays denied on ssh-*`);
      assert.match(sshPromoted.reason ?? "", /stays under upstream host policy until @deepseek-ai\/dsh-timeline declares host: 'independent'/u);
      const sshOmitted = /** @type {{ kind?: string }} */ (await hook({ name: promotedDef.name, agent: sshAgent }, next));
      assert.equal(sshOmitted.kind, "deny", `${promotedDef.name} stays denied on ssh-* when definition is omitted`);
    }

    const nativeTimelineTree = { name: "timeline_tree", host: "independent", execute: () => "ok" };
    assert.equal(
      (await hook({ name: "timeline_tree", definition: nativeTimelineTree, agent: sshAgent }, next)).kind,
      "allow",
      "guard steps back once upstream natively declares host: independent",
    );

    const cache = new WeakMap();
    const promotedHostDefs = new WeakSet();
    let wrapCalls = 0;
    const rawOpen = { name: "terminal_open", execute: (/** @type {any} */ args, /** @type {any} */ _exec) => args };
    const opts = {
      promotedHostDefs,
      wrapTerminalOpen: (/** @type {any} */ args) => {
        wrapCalls += 1;
        return { ...args, cwd: `wrapped:${args.cwd}` };
      },
    };
    const once = promoteToolDefinition(rawOpen, cache, opts);
    const twice = promoteToolDefinition(once, cache, opts);
    assert.equal(twice, once, "re-promoting an already promoted terminal_open keeps exact identity");
    assert.equal(promotedHostDefs.has(once), true);
    assert.deepEqual(twice.execute({ cwd: "/tmp" }, {}), { cwd: "wrapped:/tmp" });
    assert.equal(wrapCalls, 1, "wrapTerminalOpen must run only once even after re-promotion");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real ToolsService promotes pre-loaded timeline and terminal tools via selectBaseRoot and restores on dispose", async () => {
  const { WSL_BRIDGED_TIMELINE_TOOLS } = await import("../lib/run-code-guard.js");
  const req = createRequire(import.meta.resolve("@deepseek-ai/dsh-tools"));
  const { createScope } = await import(pathToFileURL(req.resolve("@deepseek-ai/dsh-scope")).href);
  const root = mkdtempSync(join(tmpdir(), "wsl-tools-service-bridge-"));
  const store = join(root, "workspaces");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project" }));

  const makeTool = (/** @type {string} */ name, /** @type {(args: any) => string | Promise<string>} */ run) => defineTool({
    name,
    description: `${name} test tool`,
    parameters: { cwd: { type: "string" } },
    output: /** @type {const} */ ({
      schema: { type: "string" },
      render: (/** @type {unknown} */ _args, /** @type {string} */ value) => [{ type: "text", text: value }],
    }),
    execute: async (args) => await run(args),
  });

  const makeNativeRoot = () => {
    /** @type {Array<{ get: (name: string, scope?: unknown) => any; getAll: (scope?: unknown) => any[] }>} */
    const includes = [];
    /** @type {Map<string, any>} */
    const own = new Map();
    return {
      register(/** @type {any} */ tool) { own.set(tool.name, tool); return () => { own.delete(tool.name); }; },
      include(/** @type {any} */ source) { includes.push(source); return () => { const i = includes.indexOf(source); if (i >= 0) includes.splice(i, 1); }; },
      get(/** @type {string} */ name, /** @type {unknown} */ scope) {
        if (own.has(name)) return own.get(name);
        for (const source of includes) { const found = source.get(name, scope); if (found !== undefined) return found; }
        return undefined;
      },
      getAll(/** @type {unknown} */ scope) {
        const list = [...own.values()];
        for (const source of includes) list.push(...source.getAll(scope));
        return list;
      },
    };
  };

  /** Mimic upstream ExecHostToolRegistry + SwitchStyle: copy entries unless host is independent/explicit. */
  const makeSwitchHostRegistry = (/** @type {() => { id: string; cwd: string }} */ resolveHost) => {
    /** @type {{ get: (name: string, scope?: unknown) => any; getAll: (scope?: unknown) => any[] } | undefined} */
    let view;
    /** @type {WeakMap<object, object>} */
    const offered = new WeakMap();
    const offer = (/** @type {any} */ def) => {
      if (def.host === "independent" || def.host === "explicit") return def;
      let copy = offered.get(def);
      if (copy === undefined) {
        const descriptors = Object.getOwnPropertyDescriptors(def);
        descriptors.resolveHost = { value: resolveHost, enumerable: true, configurable: true, writable: false };
        descriptors.origin = { value: def, enumerable: true, configurable: true, writable: false };
        const created = /** @type {object} */ (Object.create(Object.getPrototypeOf(def), descriptors));
        offered.set(/** @type {object} */ (def), created);
        copy = created;
      }
      return copy;
    };
    return {
      register() { throw new Error("host registry has no tools of its own"); },
      include(/** @type {any} */ roots) { view = roots; return () => { if (view === roots) view = undefined; }; },
      get(/** @type {string} */ name, /** @type {unknown} */ scope) { const found = view?.get(name, scope); return found === undefined ? undefined : offer(found); },
      getAll(/** @type {unknown} */ scope) { return (view?.getAll(scope) ?? []).map(offer); },
    };
  };

  const makeToolStep = (/** @type {any} */ tools, /** @type {any} */ agent) => {
    const declarations = tools.getAll(agent);
    const byName = new Map(declarations.map((/** @type {any} */ d) => [d.name, d]));
    return {
      agent,
      declarations,
      declares: (/** @type {any} */ def) => byName.get(def.name) === def,
    };
  };

  const ctx = new Context();
  ctx.provide("systemPrompt", {
    tools: () => () => {},
    section: () => () => {},
    getSectionOrder: () => 0,
  });
  ctx.provide("workingDirectory", {
    host: () => ({ id: "wsl-ubuntu", cwd: "/home/u/project" }),
    get: () => placeholder,
  });
  ctx.plugin(ToolsService);
  await new Promise((resolve) => setImmediate(resolve));

  const disposeRoot = ctx.tools.setRoot(makeNativeRoot());
  /** @type {Array<() => void>} */
  const toolDisposers = [];
  for (const toolName of WSL_BRIDGED_TIMELINE_TOOLS) {
    toolDisposers.push(ctx.tools.register(makeTool(toolName, () => `${toolName}-ok`)));
  }
  toolDisposers.push(ctx.tools.register(makeTool("user_terminal_list", () => "user-term-ok")));
  const seenTerminalOpenCwds = /** @type {string[]} */ ([]);
  toolDisposers.push(ctx.tools.register(makeTool("terminal_open", (args) => {
    seenTerminalOpenCwds.push(String(args.cwd));
    return String(args.cwd);
  })));
  toolDisposers.push(ctx.tools.register(makeTool("plugin_manager", () => "should-not-run")));
  const disposeHosts = ctx.tools.setHosts(makeSwitchHostRegistry(() => ({ id: "wsl-ubuntu", cwd: "/home/u/project" })));

  const agent = /** @type {any} */ ({ id: "main", session: { id: "wsl", header: { cwd: placeholder } } });
  const subagent = /** @type {any} */ ({ id: "sub", session: { id: "wsl-sub", header: { cwd: placeholder } } });
  /** @type {{ ctx: any; dispose: () => Promise<void> } | undefined} */
  let subScope;
  await ctx.plugin(Object.assign(
    (/** @type {any} */ inner) => { subScope = createScope(inner, subagent); },
    { inject: ["tools", "systemPrompt"] },
  ));
  assert.ok(subScope !== undefined);
  const disposeSubRestrict = subScope.ctx.tools.restrict({ deny: ["timeline_tree"] });

  try {
    // Baseline before run-code-guard loads: timeline_tree omits host and fails with HOST_UNSUPPORTED.
    const beforeStep = makeToolStep(ctx.tools, agent);
    const beforeTree = beforeStep.declarations.find((/** @type {any} */ d) => d.name === "timeline_tree");
    assert.equal(beforeTree.host, undefined);
    assert.equal(typeof beforeTree.resolveHost, "function");

    // Now load run-code-guard AFTER global tools and host registry are already mounted.
    const guardPlugin = {
      name: "test-run-code-guard",
      apply(/** @type {any} */ scopeCtx) {
        apply(scopeCtx, { remoteWorkspaceStore: store });
      },
    };
    const guardFiber = ctx.plugin(guardPlugin);
    await new Promise((resolve) => setImmediate(resolve));

    const toolStep = makeToolStep(ctx.tools, agent);
    const byName = new Map(toolStep.declarations.map((/** @type {any} */ d) => [d.name, d]));
    for (const toolName of [...WSL_BRIDGED_TIMELINE_TOOLS, "user_terminal_list", "terminal_open"]) {
      assert.equal(byName.get(toolName)?.host, "independent", `${toolName} must be promoted`);
      assert.equal(byName.get(toolName)?.resolveHost, undefined, `${toolName} must not bind resolveHost`);
    }
    assert.equal(byName.get("plugin_manager")?.host, undefined, "unbridged local-only tool must stay unpromoted");
    assert.equal(typeof byName.get("plugin_manager")?.resolveHost, "function");

    const controller = new AbortController();
    const okBatch = await ctx.tools.execute({
      calls: [
        { type: "tool-call", id: /** @type {any} */ ("c1"), name: "timeline_tree", arguments: "{}" },
        { type: "tool-call", id: /** @type {any} */ ("c2"), name: "terminal_open", arguments: JSON.stringify({ cwd: "/home/u/project/sub" }) },
        { type: "tool-call", id: /** @type {any} */ ("c3"), name: "plugin_manager", arguments: "{}" },
      ],
      signal: controller.signal,
      agent,
      toolStep: /** @type {any} */ (toolStep),
    });
    assert.equal(okBatch.results[0]?.result.isError, false);
    assert.equal(/** @type {{ text?: string }} */ (okBatch.results[0]?.result.content[0]).text, "timeline_tree-ok");
    assert.equal(okBatch.results[1]?.result.isError, false);
    assert.equal(/** @type {{ text?: string }} */ (okBatch.results[1]?.result.content[0]).text, "sub");
    assert.deepEqual(seenTerminalOpenCwds, ["sub"], "terminal_open cwd must be rewritten exactly once");
    assert.equal(okBatch.results[2]?.result.isError, true);
    assert.equal(okBatch.results[2]?.result.error?.info?.code, "HOST_UNSUPPORTED");

    // Child scope restriction still hides timeline_tree.
    assert.equal(
      ctx.tools.getAll(subagent).some((d) => d.name === "timeline_tree"),
      false,
      "scoped tools.restrict({ deny: ['timeline_tree'] }) must stay effective",
    );

    // Disposing timeline_tree registration removes it immediately.
    toolDisposers[0]?.();
    assert.equal(ctx.tools.get("timeline_tree", agent), undefined);

    // Disposing run-code-guard restores selectBaseRoot so pre-loaded tools revert to host: undefined.
    await guardFiber.dispose();
    const afterUserTerm = ctx.tools.get("user_terminal_list", agent);
    assert.equal(afterUserTerm?.host, undefined);
    assert.equal(typeof afterUserTerm?.resolveHost, "function");
  } finally {
    disposeSubRestrict();
    await subScope?.dispose();
    disposeHosts();
    for (const dispose of toolDisposers) dispose();
    disposeRoot();
    rmSync(root, { recursive: true, force: true });
  }
});

test("promoteToolDefinition wraps lsp to propagate Layer B worktree host.cwd via AsyncLocalStorage", async () => {
  const { currentWslLspContext } = await import("../lib/lsp-confinement.js");
  const root = mkdtempSync(join(tmpdir(), "wsl-lsp-ctx-guard-"));
  const store = join(root, "workspaces");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project" }));
  /** @type {any} */
  let registeredLsp;
  let activeHost = { id: "wsl-ubuntu", cwd: "/home/u/project/.agents/worktrees/feat" };
  let activeCwd = placeholder;
  const toolsStub = {
    register(/** @type {any} */ def) { registeredLsp = def; return () => {}; },
    include() { return () => {}; },
    selectBaseRoot() { return { get: () => undefined, getAll: () => [] }; },
  };
  const ctx = {
    on() { return () => {}; },
    effect() {},
    inject(/** @type {string[]} */ names, /** @type {(scope: any) => void} */ callback) {
      if (names.includes("tools")) callback(ctx);
    },
    get(/** @type {string} */ name) {
      if (name === "workingDirectory") {
        return {
          get: () => activeCwd,
          host: () => activeHost,
        };
      }
      if (name === "tools") return toolsStub;
      return undefined;
    },
  };
  try {
    apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    const rawLsp = {
      name: "lsp",
      execute() { return currentWslLspContext(); },
    };
    toolsStub.register(rawLsp);
    assert.equal(registeredLsp?.host, "independent");
    const wslAgent = { session: { header: { cwd: placeholder } } };
    assert.deepEqual(
      registeredLsp.execute({}, { agent: wslAgent }),
      {
        handleId: "wsl-ubuntu",
        hostCwd: "/home/u/project/.agents/worktrees/feat",
        workspaceRoot: "/home/u/project",
        localRoot: realpathSync.native(placeholder),
      },
    );
    activeHost = /** @type {any} */ (undefined);
    activeCwd = join(root, "local-windows-project");
    const localAgent = { session: { header: { cwd: activeCwd } } };
    assert.equal(registeredLsp.execute({}, { agent: localAgent }), undefined);
    assert.equal(registeredLsp.execute({}, {}), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run_code is allowed on confirmed WSL hosts only while ptc-runtime-wsl is active", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-run-code-ptc-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-test", cwd: "/home/u/project", directory: "project" }));
  try {
    const config = { remoteWorkspaceStore: store };
    const active = { wslPtcActive: true };
    assert.match(remoteRunCodeDenial(config, "run_code", placeholder) ?? "", /run_code is disabled/u, "inactive runtime stays fail-closed");
    assert.equal(remoteRunCodeDenial(config, "run_code", placeholder, undefined, undefined, active), undefined);
    assert.equal(remoteRunCodeDenial(config, "run_code", placeholder, { id: "wsl-test", cwd: "/home/u/project" }, undefined, active), undefined);
    assert.match(
      remoteRunCodeDenial(config, "run_code", placeholder, { id: "ssh-prod", cwd: "/srv/app" }, undefined, active) ?? "",
      /run_code is disabled/u,
      "a non-WSL explicit host is still denied",
    );
    assert.match(remoteRunCodeDenial(config, "load_workspace_dependencies", placeholder, undefined, undefined, active) ?? "", /disabled/u);
    assert.equal(
      remoteRunCodeDenial(config, "run_code", root, { id: "wsl-ubuntu", cwd: "/home/u" }, undefined, active),
      undefined,
      "an unmapped WSL execution host is allowed when active",
    );
    assert.match(
      remoteRunCodeDenial(config, "run_code", root, { id: "wsl-ubuntu", cwd: "/home/u" }) ?? "",
      /execution host wsl-ubuntu/u,
    );
    assert.notEqual(
      remoteRunCodeDenial(config, "run_code", placeholder, undefined, undefined, { wslPtcActive: true, isWslHost: () => false }),
      undefined,
      "a host rejected by the predicate stays denied",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the ref-counted active marker survives overlapping registrations", async () => {
  const { isWslPtcRuntimeActive } = await import("../lib/ptc-wsl-bridge.js");
  const carrier = {};
  assert.equal(isWslPtcRuntimeActive(carrier), false);
  const first = markWslPtcRuntimeActive(carrier);
  const second = markWslPtcRuntimeActive(carrier);
  assert.equal(isWslPtcRuntimeActive(carrier), true);
  first();
  first();
  assert.equal(isWslPtcRuntimeActive(carrier), true, "an HMR replacement keeps the marker alive");
  second();
  assert.equal(isWslPtcRuntimeActive(carrier), false);
});

test("a registered custom host passes the run_code guard where the convention alone refuses it", () => {
  const execHosts = { list: () => [{ handle: "my-distro" }] };
  const ctx = { get: (/** @type {string} */ name) => name === "execHosts" ? execHosts : undefined };
  const config = /** @type {any} */ ({ remoteWorkspaceStore: "" });
  const host = { id: "my-distro", cwd: "/home/u/project" };
  assert.notEqual(remoteRunCodeDenial(config, "run_code", host.cwd, host), undefined, "the bare default knows only the wsl- convention");
  registerWslHost(execHosts, "my-distro", "ubuntu");
  assert.equal(
    remoteRunCodeDenial(config, "run_code", host.cwd, host, undefined, { wslPtcActive: true, isWslHost: (hostId) => isWslHost(ctx, hostId) }),
    undefined,
    "with the registry behind the predicate the WSL ptc runtime may run it",
  );
  assert.match(
    remoteRunCodeDenial(config, "run_code", host.cwd, host, undefined, { isWslHost: (hostId) => isWslHost(ctx, hostId) }) ?? "",
    /execution host my-distro/u,
    "and without the ptc runtime it is denied by name",
  );
});
