/**
 * Client-level explicit-consent checks for WSL mode on native Windows folders:
 * session creation and preset selection block on the consent queue, the safe
 * choice continues on the native preset, and only an explicit WSL approval
 * writes the path to auto-preset.wslWindowsWorkspaces before continuing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createConsentStore, installPresetConsentGuards, isRemoteWorkspacePlaceholderPath, isWindowsNativePath,
} from "../client/preset-consent.js";

const WINDOWS = "C:\\Users\\you\\proj";
const WINDOWS_CHILD = "C:\\Users\\you\\proj\\sub";
const OTHER = "C:\\Users\\you\\other";
const WSL = "\\\\wsl.localhost\\Ubuntu\\home\\you\\proj";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("isWindowsNativePath accepts drive and ordinary UNC paths, never WSL shares", () => {
  assert.equal(isWindowsNativePath(WINDOWS), true);
  assert.equal(isWindowsNativePath("D:/work"), true);
  assert.equal(isWindowsNativePath("\\\\server\\share\\folder"), true);
  assert.equal(isWindowsNativePath(WSL), false);
  assert.equal(isWindowsNativePath("\\\\wsl$\\Ubuntu\\home"), false);
  assert.equal(isWindowsNativePath("/home/you"), false);
  assert.equal(isWindowsNativePath(undefined), false);
});

test("isRemoteWorkspacePlaceholderPath recognizes only the official store", () => {
  const id = "0123456789abcdef";
  for (const path of [
    `C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\${id}\\proj`,
    `c:/users/you/.dsh/data/client-ui-exec-host/workspaces/${id}/proj/`,
  ]) assert.equal(isRemoteWorkspacePlaceholderPath(path), true, path);
  for (const path of [
    `C:\\Users\\you\\.dsh\\remote-workspaces\\${id}\\proj`,
    "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces",
    `C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\${id}`,
    `C:\\Users\\you\\projects\\${id}\\proj`,
    undefined,
  ]) assert.equal(isRemoteWorkspacePlaceholderPath(path), false, String(path));
});

test("the consent store queues requests and only settles from an explicit answer", async () => {
  const store = createConsentStore();
  assert.equal(store.get(), null);
  /** @type {string[]} */
  const seen = [];
  const first = store.ask({ kind: "create", path: WINDOWS }).then((choice) => { seen.push("first:" + choice); });
  const second = store.ask({ kind: "select", path: OTHER }).then((choice) => { seen.push("second:" + choice); });
  assert.equal(store.get()?.path, WINDOWS);
  store.answer(999, "wsl");
  assert.deepEqual(seen, [], "an answer for an unknown id is ignored");
  const firstRequest = store.get();
  assert.ok(firstRequest !== null);
  store.answer(firstRequest.id, "native");
  await first;
  assert.equal(store.get()?.path, OTHER);
  const secondRequest = store.get();
  assert.ok(secondRequest !== null);
  store.answer(secondRequest.id, "wsl");
  await second;
  assert.deepEqual(seen, ["first:native", "second:wsl"]);
  assert.equal(store.get(), null);
});

test("the consent store times out as native and dispose settles every pending request", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const store = createConsentStore({ timeoutMs: 100 });
  /** @type {("wsl" | "native")[]} */
  const choices = [];
  const first = store.ask({ kind: "create", path: WINDOWS }).then((choice) => choices.push(choice));
  context.mock.timers.tick(100);
  await first;
  assert.deepEqual(choices, ["native"]);
  assert.equal(store.get(), null);

  const second = store.ask({ kind: "select", path: OTHER });
  store.dispose();
  assert.equal(await second, "native");
  assert.equal(store.get(), null);
});

/**
 * Fake client services around one mutable auto-preset settings namespace.
 * @param {{ sessions?: Record<string, { cwd?: string }>, workspacePath?: string, defaultId?: string }} [options] - session summary map, workspace path, and default preset id.
 */
const harness = ({ sessions: summaries = {}, workspacePath = WINDOWS, defaultId = "wsl" } = {}) => {
  const state = { windowsWorkspaces: /** @type {string[]} */ ([]), wslWindowsWorkspaces: /** @type {string[]} */ ([]), preset: "wsl" };
  let revision = 1;
  /** @type {any[]} */
  const updates = [];
  /** @type {any[]} */
  const created = [];
  /** @type {any[][]} */
  const selected = [];
  /** @type {Set<string>} */
  const seenSettings = new Set();
  const sessions = {
    list: { getSnapshot: () => ({ byId: summaries }) },
    create: async (/** @type {any} */ opts) => { created.push(opts); return "new-session"; },
  };
  const presets = {
    list: async () => ({
      ok: true,
      value: {
        presets: [
          { id: "wsl", isDefault: defaultId === "wsl" },
          { id: "ptc", isDefault: defaultId === "ptc" },
          { id: "standard", isDefault: defaultId === "standard" },
          { id: "chat", isDefault: defaultId === "chat" },
          { id: "minimal", isDefault: defaultId === "minimal" },
        ],
      },
    }),
  };
  // Like the real RemoteNamespaceService, select is an own getter-only
  // accessor returning a fresh function per read; plain assignment throws.
  Object.defineProperty(presets, "select", {
    configurable: true,
    enumerable: true,
    get() {
      return async (/** @type {string} */ id, /** @type {string} */ preset) => {
        selected.push([id, preset]);
        return { ok: true, value: preset };
      };
    },
  });
  const settings = {
    describe: async () => ({
      ok: true,
      value: { writable: true, namespaces: [{ ns: "auto-preset", revision, value: { ...state } }] },
    }),
    update: async (/** @type {string} */ ns, /** @type {Record<string, unknown>} */ patch, /** @type {number} */ rev) => {
      updates.push([ns, patch, rev]);
      seenSettings.add(ns);
      Object.assign(state, patch);
      revision += 1;
      return { ok: true };
    },
  };
  const services = {
    sessions,
    "remote:agentPresets": presets,
    "remote:settings": settings,
    workspaces: { list: { getSnapshot: () => ({ phase: "ready", items: [{ workspaceId: "ws", path: workspacePath, sessionIds: [] }] }) } },
  };
  // Cordis exposes traceable proxies: writes through the proxy land on a
  // per-call shadow receiver, not the real implementation object.
  /** @param {object} target */
  const traceable = (target) => {
    const shadow = {};
    return new Proxy(target, {
      get(t, prop, receiver) {
        if (prop === Symbol.for("cordis.original")) return t;
        const value = Reflect.get(t, prop, receiver);
        return typeof value === "function" ? value.bind(t) : value;
      },
      set(t, prop, value) {
        return Reflect.set(t, prop, value, shadow);
      },
    });
  };
  const views = Object.fromEntries(Object.entries(services).map(([name, value]) => [name, traceable(value)]));
  const ctx = /** @type {any} */ ({ get: (/** @type {string} */ name) => views[name] });
  return { ctx, state, updates, created, selected, sessions, presets, workspaces: services.workspaces };
};

test("creating a session on a Windows folder with WSL default blocks until native is chosen", async () => {
  const h = harness();
  const prompt = createConsentStore();
  const restore = installPresetConsentGuards(h.ctx, { prompt });
  const pendingCreate = h.ctx.get("sessions").create({ workspaceId: "ws" });
  await tick();
  assert.equal(h.created.length, 0, "the original create must wait for consent");
  const request = prompt.get();
  assert.ok(request !== null);
  assert.equal(request?.kind, "create");
  assert.equal(request?.path, WINDOWS);
  prompt.answer(request.id, "native");
  assert.equal(await pendingCreate, "new-session");
  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].agentPreset, "ptc", "the safe choice continues on the host preset");
  assert.deepEqual(h.state.wslWindowsWorkspaces, [], "native choice records no WSL approval");
  restore();
});

test("WSL is used on a Windows folder only after explicit approval, then remembered and revocable in settings", async () => {
  const h = harness();
  const prompt = createConsentStore();
  const restore = installPresetConsentGuards(h.ctx, { prompt });
  const pending = h.ctx.get("sessions").create({ cwd: WINDOWS, agentPreset: "wsl" });
  await tick();
  assert.equal(h.created.length, 0);
  const request = prompt.get();
  assert.ok(request !== null);
  assert.equal(request?.kind, "create");
  assert.equal(h.updates.length, 0, "opening the modal alone never writes consent");
  prompt.answer(request.id, "wsl");
  assert.equal(await pending, "new-session");
  assert.deepEqual(h.state.wslWindowsWorkspaces, [WINDOWS]);
  assert.equal(h.updates.length, 1);
  assert.equal(h.created[0].agentPreset, "wsl");
  assert.equal(h.created[0].cwd, WINDOWS);

  const child = h.ctx.get("sessions").create({ cwd: WINDOWS_CHILD, agentPreset: "wsl" });
  assert.equal(await child, "new-session", "an approved folder covers its children without asking again");
  assert.equal(h.created[1].agentPreset, "wsl");
  assert.equal(prompt.get(), null);

  h.state.wslWindowsWorkspaces = [];
  const again = h.ctx.get("sessions").create({ cwd: WINDOWS_CHILD, agentPreset: "wsl" });
  await tick();
  assert.equal(h.created.length, 2, "revoking the approval in settings makes the prompt return");
  const current = prompt.get();
  assert.ok(current !== null);
  prompt.answer(current.id, "native");
  await again;
  assert.equal(h.created[2].agentPreset, "ptc");
  restore();
});

test("an explicitly selected WSL preset on a blank Windows session also requires consent", async () => {
  const h = harness({ sessions: { s1: { cwd: WINDOWS } } });
  const prompt = createConsentStore();
  const restore = installPresetConsentGuards(h.ctx, { prompt });
  const first = h.ctx.get("remote:agentPresets").select("s1", "wsl");
  await tick();
  assert.deepEqual(h.selected, [], "select waits for consent");
  const request = prompt.get();
  assert.ok(request !== null);
  assert.equal(request?.kind, "select");
  prompt.answer(request.id, "native");
  assert.deepEqual(await first, { ok: true, value: "ptc" });
  assert.deepEqual(h.selected, [["s1", "ptc"]]);
  assert.deepEqual(h.state.wslWindowsWorkspaces, []);

  const second = h.ctx.get("remote:agentPresets").select("s1", "wsl");
  await tick();
  const secondRequest = prompt.get();
  assert.ok(secondRequest !== null);
  prompt.answer(secondRequest.id, "wsl");
  assert.deepEqual(await second, { ok: true, value: "wsl" });
  assert.deepEqual(h.selected[1], ["s1", "wsl"]);
  assert.deepEqual(h.state.wslWindowsWorkspaces, [WINDOWS]);
  restore();
});

test("a custom access.preset target is guarded on select, not only the built-in wsl fallback", async () => {
  const h = harness({ sessions: { s1: { cwd: WINDOWS } } });
  h.state.preset = "linux";
  const prompt = createConsentStore();
  const restore = installPresetConsentGuards(h.ctx, { prompt });
  const pending = h.ctx.get("remote:agentPresets").select("s1", "linux");
  await tick();
  assert.deepEqual(h.selected, [], "selecting the configured custom target waits for consent");
  const request = prompt.get();
  assert.ok(request !== null);
  assert.equal(request?.kind, "select");
  assert.equal(request?.path, WINDOWS);
  assert.equal(request?.target, "linux");
  prompt.answer(request.id, "native");
  assert.deepEqual(await pending, { ok: true, value: "ptc" });
  assert.deepEqual(h.selected, [["s1", "ptc"]], "declining falls back to the host preset");
  assert.deepEqual(h.state.wslWindowsWorkspaces, [], "declining writes no consent");

  const approved = h.ctx.get("remote:agentPresets").select("s1", "linux");
  await tick();
  const second = prompt.get();
  assert.ok(second !== null);
  prompt.answer(second.id, "wsl");
  assert.deepEqual(await approved, { ok: true, value: "linux" });
  assert.deepEqual(h.selected.at(-1), ["s1", "linux"], "approval continues on the custom target");
  assert.deepEqual(h.state.wslWindowsWorkspaces, [WINDOWS]);
  restore();
});

test("non-WSL paths, other presets, and approved folders bypass the prompt", async () => {
  const h = harness({ sessions: { distro: { cwd: WSL }, native: { cwd: WINDOWS } } });
  h.state.wslWindowsWorkspaces = [WINDOWS];
  const prompt = createConsentStore();
  const restore = installPresetConsentGuards(h.ctx, { prompt });
  await h.sessions.create({ cwd: WSL, agentPreset: "wsl" });
  await h.sessions.create({ cwd: WINDOWS, agentPreset: "wsl" });
  await h.sessions.create({ cwd: WINDOWS, agentPreset: "minimal" });
  await h.ctx.get("remote:agentPresets").select("distro", "wsl");
  await h.ctx.get("remote:agentPresets").select("native", "wsl");
  await h.ctx.get("remote:agentPresets").select("native", "minimal");
  assert.equal(prompt.get(), null, "none of these actions prompts");
  assert.equal(h.created.length, 3);
  assert.equal(h.selected.length, 3);
  restore();
});

test("disposing the guard restores both original client methods", async () => {
  const h = harness();
  const sessions = h.sessions;
  const presets = h.presets;
  const originalCreate = sessions.create;
  const originalSelect = Object.getOwnPropertyDescriptor(presets, "select");
  const prompt = createConsentStore();
  const restore = installPresetConsentGuards(h.ctx, { prompt });
  assert.notEqual(sessions.create, originalCreate);
  const replaced = Object.getOwnPropertyDescriptor(presets, "select");
  assert.equal(typeof replaced?.value, "function", "the getter-only remote method was replaced with a data method");
  assert.equal(replaced?.get, undefined);
  restore();
  assert.equal(sessions.create, originalCreate);
  assert.equal(Object.getOwnPropertyDescriptor(presets, "select")?.get, originalSelect?.get);
  assert.equal(Object.getOwnPropertyDescriptor(presets, "select")?.value, undefined);
});

test("a real WSL UNC workspace refuses the experimental ExecHost preset without rewriting the choice", async () => {
  const h = harness({ sessions: { distro: { cwd: WSL } } });
  const prompt = createConsentStore();
  const restore = installPresetConsentGuards(h.ctx, { prompt });
  await assert.rejects(
    h.sessions.create({ cwd: WSL, agentPreset: "wsl-exec-host" }),
    /当前目录仍是旧版 WSL 工作区.*WSL 环境（旧版）/u,
  );
  assert.equal(h.created.length, 0, "no session is created under a substituted preset");

  const refused = await h.ctx.get("remote:agentPresets").select("distro", "wsl-exec-host");
  assert.equal(refused.ok, false, "the preset switch reports a refusal");
  assert.match(refused.error.message, /当前目录仍是旧版 WSL 工作区.*WSL 环境（旧版）/u);
  assert.deepEqual(refused.error.details, {}, "the refusal carries the details object the selector reads");
  assert.equal(h.selected.length, 0, "the Host never receives a different preset");
  assert.equal(prompt.get(), null, "the refusal asks no Windows-access consent question");

  assert.equal(await h.sessions.create({ cwd: WSL, agentPreset: "wsl" }), "new-session");
  assert.equal(h.created[0]?.agentPreset, "wsl", "an explicit valid WSL choice is left untouched");
  await h.ctx.get("remote:agentPresets").select("distro", "wsl");
  assert.deepEqual(h.selected.at(-1), ["distro", "wsl"], "an explicit valid WSL selection still reaches the Host");
  restore();
});

test("remote placeholder workspaces always create and select the experimental ExecHost preset", async () => {
  for (const remote of [
    "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj",
  ]) {
    const h = harness({ sessions: { blank: { cwd: remote } } });
    const prompt = createConsentStore();
    const restore = installPresetConsentGuards(h.ctx, { prompt });
    assert.equal(await h.ctx.get("sessions").create({ cwd: remote }), "new-session");
    assert.equal(h.created[0].agentPreset, "wsl-exec-host", remote);
    assert.equal(prompt.get(), null, "no Windows-access consent question for a managed remote placeholder");
    await h.ctx.get("remote:agentPresets").select("blank", "standard");
    assert.deepEqual(h.selected.at(-1), ["blank", "wsl-exec-host"], "the UI's standard default is redirected to the remote preset");
    await h.ctx.get("remote:agentPresets").select("blank", "wsl");
    assert.deepEqual(h.selected.at(-1), ["blank", "wsl-exec-host"], "Layer A preset cannot be chosen on a managed placeholder");
    restore();
  }
});

test("displayed native WSL paths keep the ExecHost preset guards for remote workspaces", async () => {
  const remote = "/home/you/proj";
  const h = harness({ sessions: { blank: { cwd: remote } }, workspacePath: remote });
  const prompt = createConsentStore();
  const restore = installPresetConsentGuards(h.ctx, { prompt });
  assert.equal(await h.ctx.get("sessions").create({ workspaceId: "ws" }), "new-session");
  assert.equal(h.created.at(-1)?.agentPreset, "wsl-exec-host", "a workspaceId whose displayed path is POSIX still selects the remote preset");
  assert.equal(prompt.get(), null, "no Windows-access consent question for a displayed remote path");
  await h.ctx.get("remote:agentPresets").select("blank", "standard");
  assert.deepEqual(h.selected.at(-1), ["blank", "wsl-exec-host"], "the UI's standard default is redirected on a displayed remote path");
  await h.ctx.get("remote:agentPresets").select("blank", "wsl");
  assert.deepEqual(h.selected.at(-1), ["blank", "wsl-exec-host"], "the Layer A preset stays redirected on a displayed remote path");
  restore();
});

test("fallback host preset uses registry default dynamically and falls back to ptc when default is WSL or unreadable", async () => {
  const winDir = "C:\\Users\\you\\project";
  // When registry default is wsl (or unreadable), fallback defaults to "ptc".
  const h = harness({ defaultId: "wsl" });
  const prompt = createConsentStore();
  const restore = installPresetConsentGuards(h.ctx, { prompt });
  const pending = h.ctx.get("sessions").create({ cwd: winDir, agentPreset: "wsl" });
  await tick();
  const ask = prompt.get();
  assert.ok(ask !== null);
  assert.equal(ask.hostPreset, "ptc", "WSL default falls back to ptc");
  prompt.answer(ask.id, "native");
  assert.equal(await pending, "new-session");
  assert.equal(h.created.at(-1)?.agentPreset, "ptc");
  restore();

  // Explicit hostPreset override is preserved.
  const h2 = harness({ defaultId: "wsl" });
  const prompt2 = createConsentStore();
  const restore2 = installPresetConsentGuards(h2.ctx, { prompt: prompt2, hostPreset: "standard" });
  const pending2 = h2.ctx.get("sessions").create({ cwd: winDir, agentPreset: "wsl" });
  await tick();
  const ask2 = prompt2.get();
  assert.ok(ask2 !== null);
  assert.equal(ask2.hostPreset, "standard", "explicit hostPreset override wins");
  prompt2.answer(ask2.id, "native");
  assert.equal(await pending2, "new-session");
  assert.equal(h2.created.at(-1)?.agentPreset, "standard");
  restore2();

  // Non-WSL registry default is picked dynamically.
  const h3 = harness({ defaultId: "standard" });
  const prompt3 = createConsentStore();
  const restore3 = installPresetConsentGuards(h3.ctx, { prompt: prompt3 });
  const pending3 = h3.ctx.get("sessions").create({ cwd: winDir, agentPreset: "wsl" });
  await tick();
  const ask3 = prompt3.get();
  assert.ok(ask3 !== null);
  assert.equal(ask3.hostPreset, "standard", "non-WSL registry default is used dynamically");
  prompt3.answer(ask3.id, "native");
  assert.equal(await pending3, "new-session");
  assert.equal(h3.created.at(-1)?.agentPreset, "standard");
  restore3();
});

test("chat and minimal pass through on remote placeholders and are skipped as host fallback", async () => {
  const remote = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
  const winDir = "C:\\Users\\you\\project";
  for (const preset of ["chat", "minimal"]) {
    const h = harness({ sessions: { blank: { cwd: remote } }, defaultId: preset });
    const prompt = createConsentStore();
    const restore = installPresetConsentGuards(h.ctx, { prompt });
    await h.ctx.get("sessions").create({ cwd: remote, agentPreset: preset });
    assert.equal(h.created.at(-1)?.agentPreset, preset, `explicit ${preset} passes through on placeholder`);
    await h.ctx.get("sessions").create({ cwd: remote });
    assert.equal(h.created.at(-1)?.agentPreset, undefined, `omitted preset with ${preset} default passes through`);
    await h.ctx.get("remote:agentPresets").select("blank", preset);
    assert.deepEqual(h.selected.at(-1), ["blank", preset], `selecting ${preset} passes through on placeholder`);

    const pending = h.ctx.get("sessions").create({ cwd: winDir, agentPreset: "wsl" });
    await tick();
    const ask = prompt.get();
    assert.ok(ask !== null);
    assert.equal(ask.hostPreset, "ptc", `${preset} default is skipped in favor of ptc`);
    prompt.answer(ask.id, "native");
    await pending;
    assert.equal(h.created.at(-1)?.agentPreset, "ptc");
    restore();
  }
});
