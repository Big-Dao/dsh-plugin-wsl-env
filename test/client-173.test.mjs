/**
 * Regression coverage for GitHub issue #173 items 2, 5 and 6 in the browser
 * client: consent guard ordering/custom targets, request-storm caching and
 * retry sharing, settings revision concurrency, and async component races.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createAccessMode } from "../client/access-mode.js";
import { createAccessPrompt } from "../client/access-prompt.js";
import { readAccess, writeAccess, writeWslConsent } from "../client/access-store.js";
import { createWslPanel } from "../client/panel.js";
import { installRemoteWorkspaceDisplay, localToRemotePath, remoteToLocalPath } from "../client/remote-workspace-display.js";
import { createWindowsPathStore, createWindowsPathsPreview } from "../client/windows-paths.js";
import { dictFor, renderTemplate } from "../client/i18n.js";
import { createHookRuntime } from "./react-hook-runtime.mjs";

const WSL = "\\\\wsl.localhost\\Ubuntu\\home\\you\\proj";
const PLACEHOLDER = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
const REMOTE = "/home/you/proj";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A ready, empty mode snapshot for direct panel mounts. */
const PANEL_MODE_STATE = {
  phase: "ready",
  data: {
    ok: true,
    version: 1,
    revision: "test",
    generatedAt: "2026-12-24T00:00:00.000Z",
    autoRepair: true,
    policyAvailable: true,
    repairSeam: { state: "active", reason: "test" },
    officialBundleAvailable: true,
    workspaces: [],
    sessions: [],
  },
  repairing: new Set(),
  repairErrors: {},
};

/** The mode store stub a direct panel mount reads; it never fetches. */
const modeStoreStub = {
  useSnapshot: () => PANEL_MODE_STATE,
  load: () => Promise.resolve(),
  repair: () => Promise.resolve(),
};

/**
 * @param {unknown} body - JSON-serializable response payload.
 * @param {number} [status] - HTTP status.
 * @returns {Response} a JSON response.
 */
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

/** @returns {{ promise: Promise<unknown>, resolve: (value: unknown) => void }} a manually settled promise. */
const createDeferred = () => {
  /** @type {(value: unknown) => void} */
  let resolve = () => {};
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve: (value) => resolve(value) };
};

/** @typedef {import("./react-hook-runtime.mjs").HookApi} HookRuntime */

/** @type {HookRuntime | null} */
let activeHooks = null;

/**
 * Build the React stand-in handed to the client components under test.
 * @returns {ReactApi & { useMemo: HookRuntime["useMemo"] }} the fake React API.
 */
const makeReact = () => {
  /**
   * @param {unknown} type
   * @param {Record<string, unknown> | null} [props]
   * @param {...unknown} children
   */
  const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } });
  /**
   * @template T
   * @param {T | (() => T)} initial
   * @returns {[T, (next: T | ((previous: T) => T)) => void]}
   */
  const useState = (initial) => activeHooks === null
    ? [typeof initial === "function" ? /** @type {() => T} */ (initial)() : initial, () => {}]
    : activeHooks.useState(initial);
  /**
   * @param {() => void | (() => void)} run
   * @param {readonly unknown[]} [deps]
   */
  const useEffect = (run, deps) => { activeHooks?.useEffect(run, deps); };
  /**
   * @template T
   * @param {T} initial
   * @returns {{ current: T }}
   */
  const useRef = (initial) => activeHooks === null ? { current: initial } : activeHooks.useRef(initial);
  /**
   * @template T
   * @param {() => T} factory
   * @param {readonly unknown[]} deps
   * @returns {T}
   */
  const useMemo = (factory, deps) => activeHooks === null ? factory() : activeHooks.useMemo(factory, deps);
  return { createElement, useState, useEffect, useRef, useMemo };
};

/**
 * Render a component through the hook runtime and flush its effects.
 * @param {unknown} component - the component function.
 * @param {Record<string, unknown>} initialProps - initial props.
 */
const mountComponent = (component, initialProps) => {
  if (typeof component !== "function") throw new Error("expected a component function");
  const renderComponent = /** @type {(props: Record<string, unknown>) => unknown} */ (component);
  let props = initialProps;
  let dirty = false;
  /** @type {unknown} */
  let element;
  const runtime = createHookRuntime(() => { dirty = true; });
  const render = () => {
    const previous = activeHooks;
    activeHooks = runtime.api;
    try {
      runtime.begin();
      element = renderComponent(props);
      runtime.commit();
    } finally {
      activeHooks = previous;
    }
  };
  render();
  return {
    current: () => element,
    rerender(nextProps = props) {
      props = nextProps;
      dirty = false;
      render();
    },
    async settle(rounds = 20) {
      for (let index = 0; index < rounds; index += 1) {
        await tick();
        if (!dirty) return;
        dirty = false;
        render();
      }
      throw new Error("the component did not settle");
    },
    unmount: () => runtime.unmount(),
    stateChanges: runtime.stateChanges,
  };
};

/**
 * Whether an element tree node carries props satisfying a predicate.
 * @typedef {{ type?: unknown, props?: Record<string, unknown> }} FakeElement
 */

/**
 * @param {unknown} node - element tree.
 * @param {(element: FakeElement) => boolean} predicate - match.
 * @returns {FakeElement | undefined} the first matching element.
 */
const findElement = (node, predicate) => {
  if (node === null || node === undefined || typeof node === "string") return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof node !== "object") return undefined;
  const element = /** @type {FakeElement} */ (node);
  if (element.props !== undefined && predicate(element)) return element;
  return findElement(element.props?.children, predicate);
};

/**
 * @param {unknown} node - element tree.
 * @returns {string[]} all string children.
 */
const textsOf = (node) => {
  if (node === null || node === undefined) return [];
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(textsOf);
  if (typeof node !== "object") return [];
  return textsOf(/** @type {FakeElement} */ (node).props?.children);
};

/**
 * @param {unknown} tree - rendered tree.
 * @param {string} label - button label.
 * @returns {FakeElement | undefined} the labelled button element.
 */
const buttonByLabel = (tree, label) => findElement(tree, (element) => element.props?.label === label);

/**
 * A fake auto-preset settings service backed by one mutable namespace.
 * @param {{ paths?: string[], wslWindows?: string[], preset?: string, revision?: number }} [options] - initial row.
 */
const makeSettings = ({ paths = [], wslWindows = [], preset = "wsl", revision = 7 } = {}) => {
  const state = { windowsWorkspaces: paths, wslWindowsWorkspaces: wslWindows, preset };
  let currentRevision = revision;
  /** @type {Array<{ ns: string, patch: Record<string, unknown>, revision: number }>} */
  const updates = [];
  let describeCalls = 0;
  const settings = {
    describe: async () => {
      describeCalls += 1;
      return {
        ok: true,
        value: {
          writable: true,
          namespaces: [{ ns: "auto-preset", revision: currentRevision, value: { ...state } }],
        },
      };
    },
    /** @param {string} ns @param {Record<string, unknown>} patch @param {number} rev */
    update: async (ns, patch, rev) => {
      updates.push({ ns, patch, revision: rev });
      if (rev !== currentRevision) return { ok: false, error: { message: "revision conflict" } };
      Object.assign(state, patch);
      currentRevision += 1;
      return { ok: true };
    },
  };
  return {
    state,
    updates,
    settings,
    describeCalls: () => describeCalls,
    revision: () => currentRevision,
  };
};

/**
 * @param {Record<string, unknown>} services - registered fake services.
 * @returns {ClientContext} a client context backed by the map.
 */
const makeServiceCtx = (services) => /** @type {ClientContext} */ (/** @type {unknown} */ ({
  get: (/** @type {string} */ name) => services[name],
  slots: {},
  inject: () => undefined,
}));

/**
 * @param {Record<string, unknown>} services - registered fake services.
 * @returns {ClientContext} a panel context with the slot registry the panel inspects.
 */
const makePanelCtx = (services) => makeServiceCtx(services);

/**
 * @typedef {{ id?: string, factory?: (require: (name: string) => unknown) => unknown }} ClientModuleDefinition
 */

test("client index injections cover the consent guard and display services", async () => {
  /** @type {ClientModuleDefinition | undefined} */
  let definition;
  const globalRecord = /** @type {Record<string, unknown>} */ (globalThis);
  const previousWindow = globalRecord.window;
  globalRecord.window = {
    __ModuleLoader__: {
      /** @param {ClientModuleDefinition} next */
      load(next) { definition = next; },
    },
  };
  try {
    await import("../client/index.js");
    assert.ok(definition?.factory !== undefined, "client/index.js registers its module");
    const react = makeReact();
    const factory = definition.factory;
    const client = /** @type {{ apply: (ctx: unknown) => void }} */ (factory((/** @type {string} */ name) => {
      if (name === "react") return react;
      throw new Error(`unexpected require(${name})`);
    }));
    /** @type {string[][]} */
    const injections = [];
    const ctx = {
      get: () => undefined,
      slots: {
        register: () => ({}),
        inject: () => () => {},
        snapshot: () => [],
      },
      /** @param {string[]} names */
      inject(names) { injections.push([...names]); },
    };
    client.apply(ctx);
    assert.ok(
      injections.some((names) => names.includes("sessions") && names.includes("remote:agentPresets")),
      "the consent guard waits for both sessions and remote.agentPresets activation",
    );
    const display = injections.find((names) => names.includes("remote:workspaceFiles"));
    assert.ok(display !== undefined, "the display adapter injects its file service");
    for (const name of ["sessions", "remote:workspaceFiles", "workspaces", "remote:desktopFiles", "resources"]) {
      assert.ok(display?.includes(name), `remote display inject includes ${name}`);
    }
  } finally {
    if (previousWindow === undefined) delete globalRecord.window;
    else globalRecord.window = previousWindow;
  }
});

test("access-store threads the inspected revision and surfaces stale-write conflicts", async () => {
  const base = makeSettings();
  const ctx = makeServiceCtx({ "remote:settings": base.settings });
  const read = await readAccess(ctx);
  assert.equal(read.ok, true);
  if (read.ok !== true) return;
  assert.equal(read.revision, 7);
  assert.equal(read.ns, "auto-preset");

  // Another writer advances the revision after our read.
  await base.settings.update("auto-preset", { preset: "wsl" }, 7);
  assert.equal(base.revision(), 8);
  const describesBefore = base.describeCalls();
  const failure = await writeAccess(ctx, ["C:\\approved"], { revision: read.revision, ns: read.ns });
  assert.equal(base.describeCalls(), describesBefore, "writeAccess must not re-describe to hide a stale base");
  assert.equal(base.updates.at(-1)?.revision, 7, "the update carries the revision observed at read time");
  assert.match(failure ?? "", /revision conflict/u, "the conflict reaches the caller");

  const fresh = await readAccess(ctx);
  assert.equal(fresh.ok, true);
  if (fresh.ok !== true) return;
  assert.equal(fresh.revision, 8);
  assert.equal(await writeAccess(ctx, ["C:\\approved"], { revision: fresh.revision, ns: fresh.ns }), undefined);

  const beforeConsent = base.describeCalls();
  const staleConsent = await writeWslConsent(ctx, ["C:\\approved"], { revision: 8, ns: "auto-preset" });
  assert.equal(base.describeCalls(), beforeConsent, "writeWslConsent uses its passed revision, not a fresh describe");
  assert.equal(base.updates.at(-1)?.revision, 8);
  assert.match(staleConsent ?? "", /revision conflict/u);

  const latest = await readAccess(ctx);
  assert.equal(latest.ok, true);
  if (latest.ok !== true) return;
  assert.equal(await writeWslConsent(ctx, ["C:\\approved"], { revision: latest.revision, ns: latest.ns }), undefined);
  assert.deepEqual(base.state.wslWindowsWorkspaces, ["C:\\approved"]);
});

test("remote display negative lookups coalesce, cache briefly, and never notify subscribers", async () => {
  const previousFetch = globalThis.fetch;
  let now = 1000;
  let resolveCalls = 0;
  let fileCalls = 0;
  globalThis.fetch = /** @type {typeof fetch} */ (async () => {
    resolveCalls += 1;
    await tick();
    return jsonResponse({ session: null });
  });
  const snapshot = { byId: { local: { cwd: "C:\\Users\\me\\proj" } }, projectionsBySession: {} };
  const sessions = {
    list: {
      getSnapshot: () => snapshot,
      subscribe: (/** @type {() => void} */ _listener) => () => {},
    },
  };
  const files = {
    /** @param {string} _id @param {string} path */
    list: async (_id, path) => { fileCalls += 1; return { path }; },
  };
  const ctx = makeServiceCtx({ sessions, "remote:workspaceFiles": files });
  const restore = installRemoteWorkspaceDisplay(ctx, {
    now: () => now,
    negativeTtlMs: 500,
    failureBaseMs: 100,
    failureMaxMs: 300,
  });
  try {
    let notified = 0;
    sessions.list.subscribe(() => { notified += 1; });
    const [first, second] = await Promise.all([
      files.list("local", "C:\\Users\\me\\proj\\a.txt"),
      files.list("local", "C:\\Users\\me\\proj\\b.txt"),
    ]);
    assert.equal(first.path, "C:\\Users\\me\\proj\\a.txt");
    assert.equal(second.path, "C:\\Users\\me\\proj\\b.txt");
    assert.equal(fileCalls, 2);
    assert.equal(resolveCalls, 1, "concurrent lookups for one key share one request");
    assert.equal(notified, 0, "a negative answer wakes no subscriber");
    await files.list("local", "C:\\Users\\me\\proj\\c.txt");
    assert.equal(resolveCalls, 1, "the negative cache serves every read inside its TTL");
    now += 501;
    await files.list("local", "C:\\Users\\me\\proj\\d.txt");
    assert.equal(resolveCalls, 2, "an expired negative entry is looked up again");
    assert.equal(notified, 0);
  } finally {
    restore();
    globalThis.fetch = previousFetch;
  }
});

test("remote display failures back off exponentially and only a resolved mapping notifies", async () => {
  const previousFetch = globalThis.fetch;
  let now = 1000;
  let resolveCalls = 0;
  let mode = "fail";
  globalThis.fetch = /** @type {typeof fetch} */ (async () => {
    resolveCalls += 1;
    if (mode === "fail") return new Response("{}", { status: 503 });
    return jsonResponse({ sessionId: "s1", localPath: PLACEHOLDER, remoteCwd: REMOTE });
  });
  const snapshot = { byId: { s1: { cwd: PLACEHOLDER } }, projectionsBySession: {} };
  /** @type {Array<() => void>} */
  const listeners = [];
  const sessions = {
    list: {
      getSnapshot: () => snapshot,
      subscribe: (/** @type {() => void} */ listener) => { listeners.push(listener); return () => {}; },
    },
  };
  const files = {
    /** @param {string} _id @param {string} path */
    list: async (_id, path) => ({ path }),
  };
  const ctx = makeServiceCtx({ sessions, "remote:workspaceFiles": files });
  const restore = installRemoteWorkspaceDisplay(ctx, {
    now: () => now,
    negativeTtlMs: 1000,
    failureBaseMs: 100,
    failureMaxMs: 300,
  });
  try {
    let notified = 0;
    sessions.list.subscribe(() => { notified += 1; });
    const look = async () => {
      await files.list("s1", PLACEHOLDER + "/file.txt");
      await tick();
    };
    await look();
    assert.equal(resolveCalls, 1);
    assert.equal(notified, 0);
    now += 99;
    await look();
    assert.equal(resolveCalls, 1, "inside the first failure backoff no request is sent");
    now += 1;
    await look();
    assert.equal(resolveCalls, 2);
    now += 199;
    await look();
    assert.equal(resolveCalls, 2);
    now += 1;
    await look();
    assert.equal(resolveCalls, 3);
    now += 299;
    await look();
    assert.equal(resolveCalls, 3);
    now += 1;
    mode = "ok";
    await look();
    assert.equal(resolveCalls, 4);
    assert.equal(sessions.list.getSnapshot().byId.s1.cwd, REMOTE);
    assert.equal(notified, 1, "resolving a mapping wakes subscribers exactly once");
    await look();
    assert.equal(resolveCalls, 4, "the positive mapping stays cached");
    assert.equal(notified, 1);
  } finally {
    restore();
    globalThis.fetch = previousFetch;
  }
});

test("remote display root mapping and malformed resource ids never produce double slashes or throw", async () => {
  assert.equal(remoteToLocalPath({ localPath: "C:\\root", remoteCwd: "/" }, "/a"), "C:\\root\\a");
  assert.equal(remoteToLocalPath({ localPath: "C:\\root", remoteCwd: "/" }, "/"), "C:\\root");
  assert.equal(localToRemotePath({ localPath: "C:\\root", remoteCwd: "/" }, "C:\\root\\a"), "/a");
  assert.equal(localToRemotePath({ localPath: "C:\\root", remoteCwd: "/" }, "C:\\root\\a\\b"), "/a/b");
  assert.equal(localToRemotePath({ localPath: "C:\\root", remoteCwd: "/home/me/" }, "C:\\root\\a"), "/home/me/a");

  const snapshot = { byId: {}, projectionsBySession: {} };
  const sessions = { list: { getSnapshot: () => snapshot, subscribe: () => () => {} } };
  let originalCalls = 0;
  /** @type {Map<string, unknown>} */
  const providers = new Map([["file", {
    /** @param {string} address */
    async *open(address) {
      originalCalls += 1;
      yield { ok: true, value: { absolutePath: "raw", address } };
    },
  }]]);
  const ctx = makeServiceCtx({ sessions, "remote:workspaceFiles": {}, resources: { providers } });
  const restore = installRemoteWorkspaceDisplay(ctx);
  try {
    const provider = /** @type {{ open: (address: string, context: unknown) => AsyncIterable<unknown> }} */ (providers.get("file"));
    const frames = [];
    for await (const frame of provider.open("dsh-resource://file/session/%E0%A4%A/file.md", {})) frames.push(frame);
    assert.equal(originalCalls, 1);
    assert.equal(frames.length, 1, "an invalid percent escape passes the original stream through");
  } finally {
    restore();
  }
});

test("windows path store shares one backoff timer, caps the delay, recovers, and clears on last unsubscribe", async () => {
  let nextTimerId = 1;
  /** @type {Map<number, { callback: () => void, delay: number }>} */
  const timers = new Map();
  /** @type {(callback: () => void, delay: number) => ReturnType<typeof setTimeout>} */
  const setTimer = (callback, delay) => {
    const id = nextTimerId;
    nextTimerId += 1;
    timers.set(id, { callback, delay });
    return /** @type {ReturnType<typeof setTimeout>} */ (/** @type {unknown} */ (id));
  };
  /** @type {(timer: ReturnType<typeof setTimeout>) => void} */
  const clearTimer = (timer) => {
    timers.delete(/** @type {number} */ (/** @type {unknown} */ (timer)));
  };
  const runOneTimer = () => {
    const first = timers.entries().next().value;
    assert.ok(first !== undefined, "a retry timer is scheduled");
    const [id, timer] = first;
    timers.delete(id);
    timer.callback();
  };
  let calls = 0;
  let fail = true;
  const fetcher = /** @type {typeof fetch} */ (async () => {
    calls += 1;
    if (fail) return new Response("{}", { status: 404 });
    return jsonResponse({ checkedAt: 42, mappings: [] });
  });
  const store = createWindowsPathStore(fetcher, {
    now: () => 0,
    retryBaseMs: 2000,
    retryMaxMs: 8000,
    setTimer,
    clearTimer,
  });
  const unsub1 = store.subscribe(() => {});
  const unsub2 = store.subscribe(() => {});
  await Promise.all([store.ensure(), store.ensure()]);
  assert.equal(calls, 1, "two subscribers share one in-flight request");
  assert.equal(timers.size, 1, "two subscribers share one retry timer");
  assert.equal([...timers.values()][0]?.delay, 2000);
  runOneTimer();
  await tick();
  await tick();
  assert.equal(calls, 2);
  assert.equal([...timers.values()][0]?.delay, 4000);
  runOneTimer();
  await tick();
  await tick();
  assert.equal(calls, 3);
  assert.equal([...timers.values()][0]?.delay, 8000);
  runOneTimer();
  await tick();
  await tick();
  assert.equal(calls, 4);
  assert.equal([...timers.values()][0]?.delay, 8000, "backoff is capped at retryMaxMs");
  fail = false;
  runOneTimer();
  await tick();
  await tick();
  assert.equal(calls, 5);
  assert.equal(timers.size, 0, "a successful retry clears the timer");
  assert.deepEqual(store.getSnapshot().mappings, []);
  assert.equal(store.getSnapshot().error, undefined);

  fail = true;
  await store.ensure(true);
  assert.equal(timers.size, 1, "a fresh failure arms the shared retry timer");
  unsub1();
  assert.equal(timers.size, 1, "the timer stays while one subscriber remains");
  unsub2();
  assert.equal(timers.size, 0, "the last unsubscribe clears the shared retry timer");
});

test("windows path preview shares the store across instances and memoizes parsed markdown", async () => {
  const previousFetch = globalThis.fetch;
  let requests = 0;
  const Z = { drive: "Z:", root: "Z:\\", distro: "Ubuntu-24.04", unc: "\\\\wsl.localhost\\Ubuntu-24.04" };
  const cwd = "\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\project\\demo";
  globalThis.fetch = /** @type {typeof fetch} */ (async () => {
    requests += 1;
    return jsonResponse({ checkedAt: 5, mappings: [Z] });
  });
  try {
    const react = makeReact();
    const Preview = createWindowsPathsPreview(react, { useTranslate: () => (key) => key });
    let getCalls = 0;
    const turn = {
      data: {
        /** @param {string} key */
        get(key) {
          if (key !== "turn-tail") return undefined;
          getCalls += 1;
          return { closing: { blocks: [{ kind: "text", text: "doc [guide](/home/alice/project/demo/docs/guide.md)" }] } };
        },
      },
    };
    const props = {
      ctx: {},
      sessionId: "s1",
      useSessions: (/** @type {(state: unknown) => unknown} */ select) => select({ byId: { s1: { cwd } } }),
      turn,
      openFile: () => {},
    };
    const first = mountComponent(Preview, props);
    const second = mountComponent(Preview, props);
    await first.settle();
    await second.settle();
    assert.equal(requests, 1, "both preview instances share the store's request and cache");
    const firstTree = first.current();
    const secondTree = second.current();
    assert.equal(/** @type {FakeElement | undefined} */ (findElement(firstTree, (element) => element.type === "section")) !== undefined, true);
    assert.equal(/** @type {FakeElement | undefined} */ (findElement(secondTree, (element) => element.type === "section")) !== undefined, true);
    assert.equal(getCalls, 2, "closing blocks are read once per mounted instance");
    // A state rerender caused by the mapping snapshot must not re-read the turn.
    const before = getCalls;
    first.rerender(props);
    assert.equal(getCalls, before, "memoized markdown is reused for the same turn");
    first.unmount();
    second.unmount();
  } finally {
    globalThis.fetch = previousFetch;
  }
});

/**
 * UI stubs for the settings panel tests; children are inspected as elements
 * rather than rendered.
 * @param {ReturnType<typeof makeReact>} react - fake React runtime.
 */
const makePanelUi = (react) => {
  const createElement = /** @type {(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown} */ (react.createElement);
  /** @param {Record<string, unknown>} props */
  const passthrough = (props) => createElement("div", props, props.children);
  return {
    Pill: passthrough,
    Btn: passthrough,
    CopyBtn: passthrough,
    WslIcon: passthrough,
    Card: passthrough,
    CheckPill: passthrough,
    IssueList: passthrough,
    RepairList: passthrough,
    CheckDetails: passthrough,
    ResultSummary: passthrough,
  };
};

test("panel ignores async completions after unmount", async () => {
  const previousFetch = globalThis.fetch;
  const pending = createDeferred();
  const base = makeSettings();
  const ctx = makePanelCtx({ "remote:settings": base.settings });
  /** @type {string[]} */
  const requests = [];
  globalThis.fetch = /** @type {typeof fetch} */ (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url}`);
    if (url.startsWith("/api/wsl-env/plugin-update")) return jsonResponse({});
    if (url.startsWith("/api/wsl-env/status?")) return pending.promise;
    if (url === "/api/wsl-env/status") return jsonResponse({ distros: ["Ubuntu"], internalDistros: [], cached: [], running: [] });
    return jsonResponse({});
  });
  try {
    const react = makeReact();
    const WslPanel = createWslPanel(react, /** @type {ReturnType<typeof import("../client/ui.js").createUi>} */ (/** @type {unknown} */ (makePanelUi(react))), { useTranslate: () => (key) => key });
    const panel = mountComponent(WslPanel, { ctx, modeStore: modeStoreStub });
    await panel.settle(30);
    const quick = buttonByLabel(panel.current(), "btn.quick");
    assert.ok(quick !== undefined);
    const onClick = quick?.props?.onClick;
    assert.equal(typeof onClick, "function");
    /** @type {() => void} */ (onClick)();
    await panel.settle(2);
    assert.ok(panel.stateChanges() > 0);
    panel.unmount();
    const changesAfterUnmount = panel.stateChanges();
    pending.resolve(jsonResponse({ distro: "Ubuntu", verdict: "ready" }));
    await tick();
    await tick();
    assert.equal(panel.stateChanges(), changesAfterUnmount, "a late check answer does not update an unmounted panel");
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("panel onDirsCreated refuses to start a check while the target distro is busy", async () => {
  const previousFetch = globalThis.fetch;
  const pending = createDeferred();
  const base = makeSettings();
  const ctx = makePanelCtx({ "remote:settings": base.settings });
  /** @type {string[]} */
  const requests = [];
  globalThis.fetch = /** @type {typeof fetch} */ (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url}`);
    if (url.startsWith("/api/wsl-env/plugin-update")) return jsonResponse({});
    if (url.startsWith("/api/wsl-env/status?")) return pending.promise;
    if (url === "/api/wsl-env/status") return jsonResponse({ distros: ["Ubuntu"], internalDistros: [], cached: [], running: [] });
    return jsonResponse({});
  });
  try {
    const react = makeReact();
    const WslPanel = createWslPanel(react, /** @type {ReturnType<typeof import("../client/ui.js").createUi>} */ (/** @type {unknown} */ (makePanelUi(react))), { useTranslate: () => (key) => key });
    const panel = mountComponent(WslPanel, { ctx, modeStore: modeStoreStub });
    await panel.settle(30);
    const quick = buttonByLabel(panel.current(), "btn.quick");
    assert.ok(quick !== undefined);
    /** @type {() => void} */ (quick?.props?.onClick)();
    await panel.settle(2);
    const policy = findElement(panel.current(), (element) => typeof element.props?.onDirsCreated === "function");
    assert.ok(policy !== undefined, "the policy card element receives onDirsCreated");
    const before = requests.filter((entry) => entry.includes("refresh=1")).length;
    /** @type {(distro: string) => void} */ (policy?.props?.onDirsCreated)("Ubuntu");
    await tick();
    assert.equal(requests.filter((entry) => entry.includes("refresh=1")).length, before, "no second check starts while the row is busy");
    panel.unmount();
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("a slow clear result cannot clobber a newer check state", async () => {
  const previousFetch = globalThis.fetch;
  const deleteDeferred = createDeferred();
  const checkDeferred = createDeferred();
  const base = makeSettings();
  const ctx = makePanelCtx({ "remote:settings": base.settings });
  /** @type {string[]} */
  const requests = [];
  const cached = {
    distro: "Ubuntu",
    verdict: "ready",
    repaired: false,
    repairs: [],
    repairable: [],
    checkedAt: Date.now(),
    cached: true,
    source: "user",
    counts: { ok: 1, warn: 0, fail: 0, info: 0, skipped: 0, unknown: 0 },
    sections: [],
    failures: [],
    warnings: [],
    checks: [],
    notRun: 0,
    blockers: [],
    full: false,
    systemRepairable: [],
    installable: false,
  };
  globalThis.fetch = /** @type {typeof fetch} */ (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url}`);
    if (url.startsWith("/api/wsl-env/plugin-update")) return jsonResponse({});
    if (method === "DELETE" && url.startsWith("/api/wsl-env/status")) return deleteDeferred.promise;
    if (method === "GET" && url.includes("distro=Ubuntu&refresh=1")) return checkDeferred.promise;
    if (url === "/api/wsl-env/status") return jsonResponse({ distros: ["Ubuntu"], internalDistros: [], cached: [cached], running: ["Ubuntu"] });
    return jsonResponse({});
  });
  try {
    const react = makeReact();
    const WslPanel = createWslPanel(react, /** @type {ReturnType<typeof import("../client/ui.js").createUi>} */ (/** @type {unknown} */ (makePanelUi(react))), { useTranslate: () => (key) => key });
    const panel = mountComponent(WslPanel, { ctx, modeStore: modeStoreStub });
    await panel.settle(30);
    const clear = buttonByLabel(panel.current(), "btn.clear");
    assert.ok(clear !== undefined, "the stored verdict offers clear");
    /** @type {() => void} */ (clear?.props?.onClick)();
    await tick();
    const quick = buttonByLabel(panel.current(), "btn.quick");
    assert.ok(quick !== undefined);
    /** @type {() => void} */ (quick?.props?.onClick)();
    await panel.settle(2);
    assert.ok(requests.some((entry) => entry.startsWith("DELETE ")), "the clear request is in flight");
    assert.ok(requests.some((entry) => entry.includes("refresh=1")), "the newer check is in flight");
    checkDeferred.resolve(jsonResponse({ distro: "Ubuntu", verdict: "ready", checkedAt: 123, failures: [], warnings: [], repairs: [] }));
    await panel.settle(20);
    deleteDeferred.resolve(jsonResponse({ cleared: 1 }));
    await panel.settle(20);
    assert.ok(textsOf(panel.current()).includes("btn.clear") || buttonByLabel(panel.current(), "btn.clear") !== undefined, "the newer check result survives the stale clear");
    assert.equal(buttonByLabel(panel.current(), "btn.clear") !== undefined, true);
    assert.equal(textsOf(panel.current()).includes("notice.clearOneDone"), false, "the stale clear does not publish its notice");
    panel.unmount();
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("access-mode resets busy on session switch and drops stale switch completions", async () => {
  const base = makeSettings({ paths: [WSL], preset: "wsl" });
  /** @type {Array<ReturnType<typeof createDeferred>>} */
  const selectDeferreds = [];
  /** @type {Array<[string, string]>} */
  const selects = [];
  const presets = {
    list: async () => ({ ok: true, value: { presets: [{ id: "wsl", isDefault: true }, { id: "standard" }] } }),
    /** @param {string} sessionId @param {string} preset */
    select: async (sessionId, preset) => {
      selects.push([sessionId, preset]);
      const deferred = createDeferred();
      selectDeferreds.push(deferred);
      return deferred.promise;
    },
  };
  const ctx = makeServiceCtx({ "remote:settings": base.settings, "remote:agentPresets": presets });
  const react = makeReact();
  const { AccessModeBanner } = createAccessMode(react, {
    useTranslate: () => (key) => key,
    Btn: (/** @type {Record<string, unknown>} */ props) => /** @type {Function} */ (react.createElement)("button", props),
  });
  const summaries = {
    s1: { cwd: WSL, blank: true },
    s2: { cwd: WSL, blank: true },
  };
  // The banner reads the shared mode snapshot only to yield to a pending
  // legacy-session repair; an empty ready snapshot keeps its access actions.
  const modeStore = {
    useSnapshot: () => ({
      phase: "ready",
      data: {
        ok: true,
        autoRepair: true,
        policyAvailable: true,
        repairSeam: { state: "active", reason: "test" },
        workspaces: [],
        sessions: [],
      },
      repairing: new Set(),
      repairErrors: {},
    }),
  };
  const props = {
    ctx,
    sessionId: "s1",
    modeStore,
    useSessions: (/** @type {(state: unknown) => unknown} */ select) => select({ byId: summaries }),
    useProjection: (/** @type {string} */ key) => key === "workingDirectoryHost" ? null : "standard",
  };
  const banner = mountComponent(AccessModeBanner, props);
  try {
    await banner.settle(30);
    const firstSwitch = buttonByLabel(banner.current(), "banner.switch");
    assert.ok(firstSwitch !== undefined, "the host-mode reminder offers the switch");
    /** @type {() => void} */ (firstSwitch?.props?.onClick)();
    await banner.settle(2);
    assert.deepEqual(selects, [["s1", "wsl"]]);
    assert.equal(buttonByLabel(banner.current(), "banner.switch"), undefined, "the banner is busy while select is pending");

    banner.rerender({ ...props, sessionId: "s2" });
    await banner.settle(30);
    const secondSwitch = buttonByLabel(banner.current(), "banner.switch");
    assert.ok(secondSwitch !== undefined, "switching session resets busy");
    /** @type {() => void} */ (secondSwitch?.props?.onClick)();
    await banner.settle(2);
    assert.deepEqual(selects, [["s1", "wsl"], ["s2", "wsl"]]);
    assert.equal(buttonByLabel(banner.current(), "banner.switch"), undefined, "the new session's switch is busy");

    selectDeferreds[0]?.resolve({ ok: true });
    await tick();
    await banner.settle(20);
    assert.equal(base.updates.length, 0, "the stale session completion does not write settings");
    assert.equal(buttonByLabel(banner.current(), "banner.switch"), undefined, "the stale completion does not clear the new session's busy flag");

    selectDeferreds[1]?.resolve({ ok: true });
    await banner.settle(30);
    assert.equal(base.updates.length, 1, "the current session completion writes the corrected record");
    assert.equal(base.updates[0]?.revision, 7, "the write carries the revision read for the current session");
  } finally {
    banner.unmount();
  }
});

test("access prompt blocks dismissal while busy and a stale resolution cannot close a newer prompt", async () => {
  const globalRecord = /** @type {Record<string, unknown>} */ (globalThis);
  const previousDocument = globalRecord.document;
  /** @type {{ keyHandler: ((event: { key?: string }) => void) | null }} */
  const documentState = { keyHandler: null };
  globalRecord.document = {
    activeElement: null,
    /** @param {string} type @param {(event: { key?: string }) => void} listener */
    addEventListener(type, listener) { if (type === "keydown") documentState.keyHandler = listener; },
    removeEventListener() {},
  };
  /** @type {Array<{ ns: string, patch: Record<string, unknown>, revision: number }>} */
  const updates = [];
  /** @type {Array<ReturnType<typeof createDeferred>>} */
  const updateDeferreds = [];
  let revision = 7;
  const state = { windowsWorkspaces: [], wslWindowsWorkspaces: [], preset: "wsl" };
  const settings = {
    describe: async () => ({ ok: true, value: { writable: true, namespaces: [{ ns: "auto-preset", revision, value: { ...state } }] } }),
    /** @param {string} ns @param {Record<string, unknown>} patch @param {number} rev */
    update: (ns, patch, rev) => {
      updates.push({ ns, patch, revision: rev });
      const deferred = createDeferred();
      updateDeferreds.push(deferred);
      return deferred.promise.then(() => { Object.assign(state, patch); revision += 1; return { ok: true }; });
    },
  };
  let presetListCalls = 0;
  const presets = {
    list: async () => { presetListCalls += 1; return { ok: true, value: { presets: [{ id: "standard", isDefault: true }] } }; },
    select: async () => ({ ok: true }),
  };
  const ctx = makeServiceCtx({ "remote:settings": settings, "remote:agentPresets": presets });
  const react = makeReact();
  const { accessPrompt, AccessPrompt } = createAccessPrompt(react, {
    useTranslate: () => (key) => key,
    Btn: (/** @type {Record<string, unknown>} */ props) => /** @type {Function} */ (react.createElement)("button", props),
  });
  const first = { workspaceId: "w1", path: WSL };
  const second = { workspaceId: "w2", path: `${WSL}-2` };
  accessPrompt.set(first);
  const prompt = mountComponent(AccessPrompt, { ctx });
  try {
    await prompt.settle(20);
    const windowsButton = buttonByLabel(prompt.current(), "prompt.windows");
    assert.ok(windowsButton !== undefined);
    /** @type {() => void} */ (windowsButton?.props?.onClick)();
    await prompt.settle(5);
    await tick();
    assert.equal(updates.length, 1, "the Windows choice writes settings");
    assert.equal(updates[0]?.revision, 7);
    const remoteButton = buttonByLabel(prompt.current(), "prompt.remote");
    assert.equal(remoteButton?.props?.disabled, true, "close is disabled while busy");
    assert.equal(buttonByLabel(prompt.current(), "prompt.windows")?.props?.disabled, true);
    /** @type {() => void} */ (remoteButton?.props?.onClick)();
    documentState.keyHandler?.({ key: "Escape" });
    assert.equal(accessPrompt.get()?.workspaceId, "w1", "close and Escape are ignored while busy");

    accessPrompt.set(second);
    await prompt.settle(20);
    assert.equal(accessPrompt.get()?.workspaceId, "w2");
    assert.equal(buttonByLabel(prompt.current(), "prompt.windows")?.props?.disabled, false, "a newer prompt starts idle");
    /** @type {() => void} */ (buttonByLabel(prompt.current(), "prompt.windows")?.props?.onClick)();
    await prompt.settle(5);
    await tick();
    assert.equal(updates.length, 2, "the newer prompt starts its own write");
    assert.equal(buttonByLabel(prompt.current(), "prompt.remote")?.props?.disabled, true);

    updateDeferreds[0]?.resolve(undefined);
    await tick();
    await prompt.settle(20);
    assert.equal(accessPrompt.get()?.workspaceId, "w2", "the stale resolution does not close the newer prompt");
    assert.equal(buttonByLabel(prompt.current(), "prompt.remote")?.props?.disabled, true, "the stale completion does not clear the newer prompt's busy flag");
    assert.equal(presetListCalls, 0, "the stale completion does not switch sessions");
  } finally {
    prompt.unmount();
    accessPrompt.set(null);
    if (previousDocument === undefined) delete globalRecord.document;
    else globalRecord.document = previousDocument;
  }
});

/** @type {(key: string, params?: Record<string, unknown>) => string} */
const panelEnT = (key, params) => renderTemplate(dictFor("en"), key, params);

const failedRuntimeHealth = (/** @type {Record<string, unknown>} */ extra = {}) => ({
  hosts: ["wsl-Ubuntu"],
  runtime: [{ distro: "Ubuntu", phase: "error", message: "connect ETIMEDOUT 140.82.116.3:443", timestamp: 1 }],
  electronSource: "https://github.com/electron/electron/releases/download",
  fileBridge: false,
  toolBridge: false,
  workspaceChanges: [],
  ...extra,
});

/**
 * @param {(input: unknown, init?: { method?: string, headers?: Record<string, string> }) => Promise<Response>} fetchImpl
 */
const mountRuntimePanel = async (fetchImpl) => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = /** @type {typeof fetch} */ (fetchImpl);
  const react = makeReact();
  const WslPanel = createWslPanel(react, makePanelUi(react), { useTranslate: () => panelEnT });
  const base = makeSettings();
  const ctx = makePanelCtx({ "remote:settings": base.settings });
  const panel = mountComponent(WslPanel, { ctx, modeStore: modeStoreStub });
  await panel.settle(30);
  return {
    panel,
    restore: () => { panel.unmount(); globalThis.fetch = previousFetch; },
  };
};

/**
 * @param {unknown} tree - rendered tree.
 * @param {string} label - button label.
 */
const clickLabelled = (tree, label) => {
  const found = buttonByLabel(tree, label);
  const handler = found?.props?.["onClick"];
  assert.equal(typeof handler, "function", `button ${label} has an onClick handler`);
  /** @type {() => void} */ (handler)();
};

/**
 * @param {unknown} tree - rendered tree.
 * @param {string} label - button label.
 */
const buttonPropsOf = (tree, label) => {
  const found = buttonByLabel(tree, label);
  assert.ok(found?.props !== undefined, `button ${label} rendered`);
  return found.props;
};

test("panel renders failed Electron runtime error and mirror hint, and retry updates busy state and result", async () => {
  const deferred = /** @type {{ promise: Promise<Response>, resolve: (value: Response) => void }} */ (createDeferred());
  /** @type {Array<{ url: string, method?: string, contentType?: string }>} */
  const posts = [];
  const { panel, restore } = await mountRuntimePanel(async (input, init) => {
    const url = typeof input === "string" ? input : String(input);
    if (url.startsWith("/api/wsl-env/status?action=runtime-retry")) {
      posts.push({ url, method: init?.method, contentType: init?.headers?.["content-type"] });
      return deferred.promise;
    }
    if (url === "/api/wsl-env/status") {
      return jsonResponse({ distros: ["Ubuntu"], cached: [], running: [], remoteWorkspaces: failedRuntimeHealth() });
    }
    return jsonResponse({});
  });
  try {
    let text = textsOf(panel.current()).join(" ");
    assert.ok(text.includes("connect ETIMEDOUT 140.82.116.3:443"), "runtime error detail is visible");
    assert.ok(text.includes("https://npmmirror.com/mirrors/electron"), "mirror example URL is shown in hint");
    assert.ok(text.includes("https://github.com/electron/electron/releases/download"), "current download source is shown");
    assert.ok(buttonByLabel(panel.current(), "Retry download") !== undefined);
    clickLabelled(panel.current(), "Retry download");
    await panel.settle(10);
    assert.equal(buttonPropsOf(panel.current(), "Retrying…").disabled, true);
    assert.deepEqual(posts, [{
      url: "/api/wsl-env/status?action=runtime-retry&distro=Ubuntu",
      method: "POST",
      contentType: "application/json",
    }]);

    deferred.resolve(jsonResponse({
      ok: true,
      remoteWorkspaces: failedRuntimeHealth({ runtime: [{ distro: "Ubuntu", phase: "ready", timestamp: 2 }] }),
    }));
    await panel.settle(30);
    text = textsOf(panel.current()).join(" ");
    assert.ok(text.includes("Ubuntu ready"), "ready runtime appears after successful retry");
    assert.equal(buttonByLabel(panel.current(), "Retry download"), undefined);
    assert.ok(findElement(panel.current(), (el) => el.props?.role === "status") !== undefined, "ok notice rendered with role=status");
  } finally {
    restore();
  }
});

test("panel retry domain failure and network throw keep retry usable and clear busy flag; unmount-safe", async () => {
  let mode = "domain";
  const { panel, restore } = await mountRuntimePanel(async (input) => {
    const url = typeof input === "string" ? input : String(input);
    if (url.startsWith("/api/wsl-env/status?action=runtime-retry")) {
      if (mode === "domain") return jsonResponse({ ok: false, error: "GitHub still unreachable" });
      throw new Error("network offline");
    }
    if (url === "/api/wsl-env/status") return jsonResponse({ distros: ["Ubuntu"], cached: [], running: [], remoteWorkspaces: failedRuntimeHealth() });
    return jsonResponse({});
  });
  try {
    clickLabelled(panel.current(), "Retry download");
    await panel.settle(30);
    assert.equal(buttonPropsOf(panel.current(), "Retry download").disabled, false, "busy flag cleared after domain failure");
    let alertBox = findElement(panel.current(), (el) => el.props?.role === "alert");
    assert.ok(textsOf(alertBox).join(" ").includes("GitHub still unreachable"));

    mode = "network";
    clickLabelled(panel.current(), "Retry download");
    await panel.settle(30);
    alertBox = findElement(panel.current(), (el) => el.props?.role === "alert");
    assert.ok(textsOf(alertBox).join(" ").includes("network offline"), "network throw message reaches notice");

    // Click and immediately unmount before resolution settles: alive guard skips setState.
    mode = "domain";
    clickLabelled(panel.current(), "Retry download");
    panel.unmount();
  } finally {
    restore();
  }
});

test("panel renders non-error runtime phases, MB progress and none fallbacks without retry controls", async () => {
  const { panel, restore } = await mountRuntimePanel(async (input) => {
    const url = typeof input === "string" ? input : String(input);
    if (url === "/api/wsl-env/status") {
      return jsonResponse({
        distros: ["Ubuntu"],
        cached: [],
        running: [],
        remoteWorkspaces: {
          hosts: [],
          runtime: [
            { distro: "Ubuntu", phase: "downloading", loadedBytes: 10 * 1048576, totalBytes: 220 * 1048576 },
            { distro: "Debian", phase: "ready", message: 123 },
          ],
          fileBridge: true,
          toolBridge: false,
          workspaceChanges: [],
        },
      });
    }
    return jsonResponse({});
  });
  try {
    const text = textsOf(panel.current()).join(" ");
    assert.ok(text.includes("Ubuntu downloading (10 MB)"), "download progress MB shown");
    assert.ok(text.includes("Debian ready"), "non-downloading row stays compact");
    assert.equal(buttonByLabel(panel.current(), "Retry download"), undefined);
    assert.ok(!text.includes("https://npmmirror.com/mirrors/electron"), "mirror hint hidden unless a runtime failed");
  } finally {
    restore();
  }

  // Error entry without message, with empty electronSource -> default source fallback, message div omitted.
  const withoutMessage = await mountRuntimePanel(async (input) => {
    const url = typeof input === "string" ? input : String(input);
    if (url === "/api/wsl-env/status") return jsonResponse({ distros: [], cached: [], running: [], remoteWorkspaces: { hosts: [], runtime: [{ distro: "D", phase: "error" }], electronSource: "", fileBridge: false, toolBridge: false, workspaceChanges: [] } });
    return jsonResponse({});
  });
  try {
    const text = textsOf(withoutMessage.panel.current()).join(" ");
    assert.ok(text.includes("https://github.com/electron/electron/releases/download"), "empty electronSource falls back to official source");
    assert.ok(buttonByLabel(withoutMessage.panel.current(), "Retry download") !== undefined);
  } finally {
    withoutMessage.restore();
  }

  // Empty runtime and non-array runtime fall back to none label.
  for (const runtime of [[], undefined]) {
    const empty = await mountRuntimePanel(async (input) => {
      const url = typeof input === "string" ? input : String(input);
      if (url === "/api/wsl-env/status") return jsonResponse({ distros: [], cached: [], running: [], remoteWorkspaces: { hosts: [], runtime, fileBridge: false, toolBridge: false, workspaceChanges: [] } });
      return jsonResponse({});
    });
    try {
      assert.ok(textsOf(empty.panel.current()).join(" ").includes("none"));
      assert.equal(buttonByLabel(empty.panel.current(), "Retry download"), undefined);
    } finally {
      empty.restore();
    }
  }
});
