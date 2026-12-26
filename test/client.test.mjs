/**
 * Loader-level checks for the web client: the module's identity, the slots it
 * registers, the session-header "open in VS Code (WSL)" item, the
 * new-workspace access prompt, and the panel's clear actions.
 *
 * The client is a browser bundle: it registers through
 * `window.__ModuleLoader__.load` and receives React through `require`. These
 * checks load it under stand-ins for both, so what is asserted is the wiring —
 * which slots it occupies, which route the menu item posts to, and when the
 * prompt opens. A component is called as a plain function with hooks stubbed:
 * the banner's post-effect state and layout stay out of scope, because that
 * needs a renderer this repository does not ship.
 *
 *   node --test test/client.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";
import { OPEN_IN_APP_PATH } from "../lib/open-in-app.js";
import { en, zh } from "../client/catalogs.js";
import { extractCopyableCommand } from "../client/shared.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WSL = "\\\\wsl.localhost\\Ubuntu\\home\\you\\proj";
const WINDOWS = "C:\\Users\\you\\proj";

/**
 * The hook runtime the component under test should use. The client captures
 * React's hook functions when its factory runs, so the indirection is set for
 * the duration of one render and cleared afterwards.
 * @type {any}
 */
let activeHooks = null;

/**
 * The module shape the web loader's factory returns.
 * @typedef {object} ClientModule
 * @property {string[]} inject
 * @property {(ctx: any) => void} apply
 */

/**
 * One loaded client plus the sandbox its browser globals live in.
 * @typedef {object} LoadedClient
 * @property {{ id: string, factory: (require: (name: string) => any) => ClientModule }} definition
 * @property {ClientModule} module
 * @property {any} sandbox
 * @property {Array<{ url: string, method: string, body: unknown }>} modeRequests
 * @property {(next: Record<string, unknown> | "error") => void} setModeSnapshot
 */

/** The default empty mode snapshot; `"error"` simulates an unavailable route. */
const EMPTY_MODE_SNAPSHOT = {
  ok: true,
  autoRepair: true,
  policyAvailable: true,
  repairSeam: { state: "active", reason: "test" },
  officialBundleAvailable: true,
  workspaces: [],
  sessions: [],
};

/**
 * Load `client.js` under a stand-in loader and a stand-in React.
 * @returns {LoadedClient} the registered module and its sandbox.
 */
const loadClient = () => {
  const source = readFileSync(join(ROOT, "client.js"), "utf8");
  /** @type {LoadedClient["definition"] | undefined} */
  let definition;
  /** @type {Record<string, unknown> | "error"} */
  let modeSnapshot = EMPTY_MODE_SNAPSHOT;
  /** @type {Array<{ url: string, method: string, body: unknown }>} */
  const modeRequests = [];
  /** @type {(url: string, init?: any) => Promise<Response>} */
  let testFetch = async () => { throw new Error("no request expected"); };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        /** @param {LoadedClient["definition"]} next */
        load(next) { definition = next; },
      },
      sessionStorage: { getItem: () => null, setItem: () => {} },
    },
    document: { addEventListener() {}, removeEventListener() {} },
    console,
    setTimeout,
    clearTimeout,
    Response,
  };
  Object.defineProperty(sandbox, "fetch", {
    configurable: true,
    // Mode routes are always answered by the test shim so loading the store
    // never reaches a test's own request stub. Other routes stay the test's.
    get: () => async (/** @type {string} */ url, /** @type {any} */ init = {}) => {
      const path = String(url);
      if (path === "/api/wsl-env/session-modes" || path === "/api/wsl-env/session-modes/repair") {
        modeRequests.push({ url: path, method: init.method ?? "GET", body: init.body ?? null });
        const body = path.endsWith("/repair")
          ? (modeSnapshot === "error" ? { ok: false, error: "repair unavailable" } : { ok: true, repaired: true })
          : (modeSnapshot === "error" ? { ok: false, error: "mode snapshot unavailable" } : modeSnapshot);
        const status = modeSnapshot === "error" ? 500 : 200;
        return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      }
      return testFetch(url, init);
    },
    set: (/** @type {(url: string, init?: any) => Promise<Response>} */ next) => { testFetch = next; },
  });
  vm.runInNewContext(source, sandbox, { filename: "client.js" });
  if (definition === undefined) throw new Error("client.js did not register a module");
  /**
   * @param {any} type
   * @param {any} props
   * @param {any[]} children
   */
  const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } });
  const React = {
    createElement,
    // The component captures these at factory time. Route them through the
    // currently mounted runtime when there is one; otherwise keep the inert
    // stub the wiring tests rely on.
    useState: (/** @type {any} */ value) => activeHooks === null
      ? [typeof value === "function" ? value() : value, () => {}]
      : activeHooks.useState(value),
    useEffect: (/** @type {() => any} */ run, /** @type {readonly any[]} */ deps) => {
      activeHooks?.useEffect(run, deps);
    },
    // A mounted component gets a persistent ref slot from the hooks runtime,
    // like React; a plain-function render gets the inert one-shot shape.
    useRef: (/** @type {any} */ initial) => activeHooks === null
      ? { current: initial }
      : activeHooks.useRef(initial),
  };
  const client = definition.factory((name) => {
    if (name === "react") return React;
    throw new Error(`unexpected require("${name}")`);
  });
  return {
    definition,
    module: client,
    sandbox,
    modeRequests,
    /** @param {Record<string, unknown> | "error"} next - the snapshot every mode route serves. */
    setModeSnapshot(next) { modeSnapshot = next; },
  };
};

/**
 * A stand-in client root context: it runs every slot registration and every
 * service injection the module performs.
 * @param {{ sessions?: Record<string, { cwd?: string, localPath?: string }>, snapshot?: { phase: string, items: Array<{ workspaceId: string, path: string }> }, services?: Record<string, unknown>, sessionList?: unknown, registerFactory?: boolean | ((options: any, component: any) => unknown), existingDirectoryBrowserFactory?: boolean, slotSnapshot?: (root?: string) => unknown[] }} [options] - session summaries, the workspace catalog, extra services (`remote.settings`, `remote.agentPresets`), the session-list snapshot the menu reads, optional Factory registration support, and optional slot snapshot reader.
 * @returns {{ ctx: any, registrations: Array<{ spec: any, render: any }>, factories: Array<{ options: any, component: any }>, menus: any[], disposers: Array<() => void>, fireWorkspace: () => void }} the harness.
 */
const makeCtx = ({ sessions = {}, snapshot = { phase: "loading", items: [] }, services: extraServices = {}, sessionList, registerFactory = false, existingDirectoryBrowserFactory = false, slotSnapshot } = {}) => {
  /** @type {Array<{ spec: any, render: any }>} */
  const registrations = [];
  /** @type {Array<{ options: any, component: any }>} */
  const factories = [];
  /** @type {any[]} */
  const menus = [];
  /** @type {Array<() => void>} */
  const disposers = [];
  /** @type {null | (() => void)} */
  let listener = null;
  const services = {
    workspaces: {
      list: {
        getSnapshot: () => snapshot,
        /** @param {() => void} next */
        subscribe(next) {
          listener = next;
          return () => { listener = null; };
        },
      },
    },
    ...extraServices,
  };
  const registerFactoryFn = typeof registerFactory === "function"
    ? registerFactory
    : registerFactory
      ? (/** @type {any} */ options, /** @type {any} */ component) => {
        if (existingDirectoryBrowserFactory && options.name === "directory.browser") {
          throw new Error('slot factory "directory.browser" already has a definition');
        }
        factories.push({ options, component });
        return () => {};
      }
      : undefined;
  const ctx = {
    slots: {
      /**
       * @param {any} spec
       * @param {any} render
       */
      register(spec, render) {
        registrations.push({ spec, render });
        return { spec };
      },
      /**
       * @param {string} _name
       * @param {() => Generator<any, void, unknown>} install
       */
      inject(_name, install) {
        for (const entry of install()) void entry;
      },
      ...(registerFactoryFn === undefined ? {} : { registerFactory: registerFactoryFn }),
      ...(slotSnapshot === undefined ? {} : { snapshot: slotSnapshot }),
    },
    /** @param {string} name */
    get(name) { return /** @type {any} */ (services)[name]; },
    /**
     * @param {string[]} names
     * @param {(scope: any) => void} install
     */
    inject(names, install) {
      if (names.length === 0) {
        // A lifetime-only scope (the directory flow's disposers ride it).
        install({
          effect(/** @type {() => unknown} */ callback) {
            const dispose = callback();
            if (typeof dispose === "function") disposers.push(/** @type {() => void} */ (dispose));
            return dispose;
          },
        });
        return;
      }
      if (names.includes("contextMenus")) {
        install({
          contextMenus: {
            /** @param {any} options */
            register(options) { menus.push(options); return () => {}; },
          },
          sessions: { list: { getSnapshot: () => (sessionList === undefined ? { byId: sessions } : sessionList) } },
          effect(/** @type {() => unknown} */ callback) {
            const dispose = callback();
            if (typeof dispose === "function") disposers.push(/** @type {() => void} */ (dispose));
            return dispose;
          },
        });
        return;
      }
      if (names.includes("remote:execHostOption")) {
        if (/** @type {any} */ (services)["remote:execHostOption"] !== undefined) {
          install({
            get: (/** @type {string} */ name) => /** @type {any} */ (services)[name],
            effect(/** @type {() => unknown} */ callback) {
              const dispose = callback();
              if (typeof dispose === "function") disposers.push(/** @type {() => void} */ (dispose));
              return dispose;
            },
          });
        }
        return;
      }
      if (names.includes("workspaces")) {
        install({
          get: (/** @type {string} */ name) => (name === "workspaces" ? services.workspaces : undefined),
          effect(/** @type {() => unknown} */ callback) {
            const dispose = callback();
            if (typeof dispose === "function") disposers.push(/** @type {() => void} */ (dispose));
            return dispose;
          },
        });
        return;
      }
      if (names.includes("sessions")) {
        install({
          effect(/** @type {() => unknown} */ callback) {
            const dispose = callback();
            if (typeof dispose === "function") disposers.push(/** @type {() => void} */ (dispose));
            return dispose;
          },
        });
      }
    },
  };
  return {
    ctx,
    registrations,
    factories,
    menus,
    disposers,
    fireWorkspace: () => { listener?.(); },
  };
};

/**
 * The first element of a plain tree whose props satisfy a predicate.
 * @param {any} node - element, array of children, or nothing.
 * @param {(element: any) => boolean} predicate - the match.
 * @returns {any} the element, or undefined.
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
  if (predicate(node)) return node;
  // `actions` is a rendered prop of the `Card` primitive (the head buttons),
  // not one of its children, so a button search must walk it too.
  return findElement(node.props?.actions, predicate) ?? findElement(node.props?.children, predicate);
};

/**
 * All text nodes of a plain element tree.
 * @param {any} node - element, array of children, string, or nothing.
 * @returns {string[]} the strings, in tree order.
 */
const texts = (node) => {
  if (node === null || node === undefined) return [];
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(texts);
  return texts(node.props?.children);
};

/**
 * Compare a hook's dependency list the way React does.
 * @param {readonly any[] | undefined} previous - the previous list.
 * @param {readonly any[]} next - the current list.
 */
const sameDeps = (previous, next) => Array.isArray(previous) && previous.length === next.length
  && previous.every((value, index) => Object.is(value, next[index]));

/**
 * A minimal hooks runtime: state slots and passive effects, with a signal the
 * mount helper uses to rerender. Enough to drive the reminder's real state
 * machine without shipping a renderer.
 * @param {() => void} onChange - called when a state slot changes.
 */
const createHookRuntime = (onChange) => {
  /** @type {any[]} */
  const hooks = [];
  let cursor = 0;
  /** @type {Array<{ index: number, run: () => any, cleanup?: () => void }>} */
  let pending = [];
  /** @param {any} initial */
  const useState = (initial) => {
    const index = cursor;
    cursor += 1;
    if (hooks[index] === undefined) {
      hooks[index] = { value: typeof initial === "function" ? initial() : initial };
    }
    const slot = hooks[index];
    return [slot.value, (/** @type {any} */ next) => {
      const value = typeof next === "function" ? next(slot.value) : next;
      if (Object.is(value, slot.value)) return;
      slot.value = value;
      onChange();
    }];
  };
  /**
   * @param {() => any} run
   * @param {readonly any[]} [deps]
   */
  const useEffect = (run, deps) => {
    const index = cursor;
    cursor += 1;
    const previous = hooks[index];
    const changed = previous === undefined || deps === undefined || !sameDeps(previous.deps, deps);
    if (!changed) return;
    pending.push({
      index,
      run,
      ...(previous?.cleanup === undefined ? {} : { cleanup: previous.cleanup }),
    });
    hooks[index] = { deps };
  };
  /**
   * A persistent ref slot, the way React keeps one across renders.
   * @param {any} initial - the initial current value.
   * @returns {{ current: any }} the ref object.
   */
  const useRef = (initial) => {
    const index = cursor;
    cursor += 1;
    if (hooks[index] === undefined) hooks[index] = { current: initial };
    return hooks[index];
  };
  return {
    useState,
    useEffect,
    useRef,
    begin() {
      cursor = 0;
      pending = [];
    },
    commit() {
      for (const effect of pending) {
        if (typeof effect.cleanup === "function") effect.cleanup();
        const cleanup = effect.run();
        hooks[effect.index].cleanup = typeof cleanup === "function" ? cleanup : undefined;
      }
    },
    unmount() {
      for (const slot of hooks) {
        if (typeof slot.cleanup === "function") slot.cleanup();
      }
    },
  };
};

/**
 * Render one function component and drive its effects until the tree is
 * stable. The component runs for real; only React's plumbing is substituted.
 * @param {(props: any) => any} Component - the component to mount.
 * @param {any} props - its props.
 */
const mountComponent = (Component, props) => {
  let dirty = false;
  /** @type {any} */
  let element;
  const runtime = createHookRuntime(() => { dirty = true; });
  const render = () => {
    const previous = activeHooks;
    activeHooks = runtime;
    try {
      runtime.begin();
      element = Component(props);
      runtime.commit();
    } finally {
      activeHooks = previous;
    }
  };
  render();
  return {
    current: () => element,
    /** @param {number} [rounds] - the maximum number of flush rounds. */
    async settle(rounds = 20) {
      for (let index = 0; index < rounds; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (!dirty) return;
        dirty = false;
        render();
      }
      throw new Error("the component did not settle");
    },
    unmount: () => runtime.unmount(),
  };
};

/**
 * The first element with this button label.
 * @param {any} tree - the rendered tree.
 * @param {string} label - the label to find.
 * @returns {any} the Btn element, or undefined.
 */
const buttonOf = (tree, label) => findElement(tree, (element) => element.props?.label === label);

/**
 * Click the button with this label.
 * @param {any} tree - the rendered tree.
 * @param {string} label - the label to click.
 */
const click = (tree, label) => {
  const button = buttonOf(tree, label);
  assert.ok(button !== undefined, `the tree offers "${label}"`);
  button.props.onClick();
};

/**
 * One JSON response for a fetch stub.
 * @param {unknown} body - the payload to serialize.
 * @param {number} [status] - the HTTP status.
 * @returns {Response} the response.
 */
const jsonReply = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

/**
 * A stand-in `window.sessionStorage` that keeps writes.
 * @param {any} sandbox - the loaded client's sandbox.
 * @returns {Map<string, string>} the backing store.
 */
const memoryStorage = (sandbox) => {
  /** @type {Map<string, string>} */
  const store = new Map();
  sandbox.window.sessionStorage = {
    /** @param {string} key */
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    /** @param {string} key @param {string} value */
    setItem: (key, value) => { store.set(key, String(value)); },
  };
  return store;
};

/**
 * A complete mode snapshot from the Host route, with optional overrides.
 * @param {Record<string, unknown>} [overrides] - fields replacing the defaults.
 * @returns {Record<string, unknown>} the snapshot.
 */
const modeSnapshot = (overrides = {}) => ({
  ok: true,
  autoRepair: true,
  policyAvailable: true,
  repairSeam: { state: "active", reason: "test" },
  officialBundleAvailable: true,
  workspaces: [],
  sessions: [],
  ...overrides,
});

/**
 * One session entry from the Host snapshot.
 * @param {Record<string, unknown>} [overrides] - fields replacing the defaults.
 * @returns {Record<string, unknown>} the session entry.
 */
const modeSession = (overrides = {}) => ({
  sessionId: "s1",
  type: "wsl-b",
  mismatch: false,
  repair: { needed: false, targetAvailable: false, state: "none" },
  ...overrides,
});

/**
 * One workspace entry from the Host snapshot.
 * @param {Record<string, unknown>} [overrides] - fields replacing the defaults.
 * @returns {Record<string, unknown>} the workspace entry.
 */
const modeWorkspace = (overrides = {}) => ({
  workspaceId: "w-1",
  title: "proj",
  mode: "wsl-b",
  tags: [],
  migration: { state: "not-needed" },
  sessionCount: 1,
  ...overrides,
});

/**
 * Load the client and expose the reminder slots with their real props.
 * @param {{ summary?: Record<string, unknown>, preset?: string | null, execHost?: unknown, target?: string, paths?: string[], settings?: boolean | "throws", presets?: boolean, locale?: string, registerFactory?: boolean, slotSnapshot?: (root?: string) => unknown[] }} [options] - session summary, projected preset, projected execution host, configured target, recorded paths, how the settings service behaves, whether the preset service exists, the harness active language (absent keeps the historical Chinese fallback), and optional slot-health snapshot stubs.
 */
const accessHarness = ({ summary = {}, preset = "standard", execHost = null, target = "wsl", paths = [], settings = true, presets = true, locale, registerFactory = false, slotSnapshot } = {}) => {
  /** @type {Array<{ ns: string, patch: Record<string, unknown>, revision: unknown }>} */
  const updates = [];
  /** @type {Array<[string, string]>} */
  const selects = [];
  /** @type {{ ok: boolean, error?: { message: string } }} */
  let selectAnswer = { ok: true };
  /** @type {{ ok: boolean, error?: { message: string } }} */
  let updateAnswer = { ok: true };
  const { module: client, sandbox, modeRequests, setModeSnapshot } = loadClient();
  /** @type {{ value: string | null }} */
  const projection = { value: preset };
  /** @type {{ value: unknown }} */
  const execHostProjection = { value: execHost };
  /** @type {Record<string, unknown>} */
  const settingsService = settings === "throws"
    ? { describe: async () => { throw new Error("settings host unavailable"); } }
    : settings
      ? {
        describe: async () => ({
          ok: true,
          value: {
            writable: true,
            namespaces: [{
              ns: "auto-preset",
              revision: 7,
              value: { windowsWorkspaces: paths, preset: target },
            }],
          },
        }),
        /**
         * @param {string} ns
         * @param {Record<string, unknown>} patch
         * @param {unknown} revision
         */
        update: async (ns, patch, revision) => {
          updates.push({ ns, patch, revision });
          return updateAnswer;
        },
      }
      : {};
  // A stand-in harness `locale` service: the active language plus a change
  // subscription, so a test can render English and drive a live language switch.
  let activeLocale = locale;
  /** @type {Set<() => void>} */
  const localeListeners = new Set();
  const localeService = locale === undefined ? undefined : {
    getLocale: () => ({ active: activeLocale ?? "en", revision: 0 }),
    /** @param {() => void} fn */
    subscribe: (fn) => { localeListeners.add(fn); return () => { localeListeners.delete(fn); }; },
  };
  const services = {
    ...(settings === true || settings === "throws" ? { "remote:settings": settingsService } : {}),
    ...(localeService === undefined ? {} : { locale: localeService }),
    ...(presets
      ? {
        "remote:agentPresets": {
          /**
           * @param {string} sessionId
           * @param {string} next
           */
          select: async (sessionId, next) => {
            selects.push([sessionId, next]);
            return selectAnswer;
          },
        },
      }
      : {}),
  };
  const harness = makeCtx({ services, registerFactory, slotSnapshot });
  client.apply(harness.ctx);
  /** @param {string} name */
  const slotOf = (name) => {
    const entry = harness.registrations.find((candidate) => candidate.spec.name === name);
    assert.ok(entry !== undefined, `the module registers ${name}`);
    return entry;
  };
  /**
   * Render one captured registration with the shared slot props.
   * @param {any} entry - one registration.
   * @param {string} label - the label for failure messages.
   * @param {string} sessionId - the active session.
   * @returns {{ element: any, current: () => any, settle: (rounds?: number) => Promise<void>, unmount: () => void }} the mounted component.
   */
  const renderRegistration = (entry, label, sessionId) => {
    const element = entry.render({
      sessionId,
      useSessions: (/** @type {(state: any) => any} */ selector) => selector({ byId: { [sessionId]: summary } }),
      useProjection: (/** @type {string} */ key) => key === "workingDirectoryHost" ? execHostProjection.value : projection.value,
    });
    assert.equal(typeof element?.type, "function", `${label} renders a component`);
    return { element, ...mountComponent(element.type, element.props) };
  };
  /**
   * @param {string} name - the slot to render.
   * @param {string} [sessionId] - the active session.
   */
  const mount = (name, sessionId = "s1") => renderRegistration(slotOf(name), name, sessionId);
  /**
   * Render one registration by its id, for slots with more than one entry.
   * @param {string} name - the slot name.
   * @param {string} id - the registration id.
   * @param {string} [sessionId] - the active session.
   */
  const mountById = (name, id, sessionId = "s1") => {
    const entry = harness.registrations.find((candidate) => candidate.spec.name === name && candidate.spec.id === id);
    assert.ok(entry !== undefined, `the module registers ${name}#${id}`);
    return renderRegistration(entry, `${name}#${id}`, sessionId);
  };
  return {
    updates,
    selects,
    projection,
    execHostProjection,
    sandbox,
    registrations: harness.registrations,
    modeRequests,
    setModeSnapshot,
    slotOf,
    /** @param {string} message - the refusal the next switch returns. */
    failSwitch(message) { selectAnswer = { ok: false, error: { message } }; },
    /** @param {string} message - the refusal the next settings write returns. */
    failWrite(message) { updateAnswer = { ok: false, error: { message } }; },
    /** @param {string} next - the language to switch to, notifying every subscriber. */
    switchLocale(next) { activeLocale = next; for (const fn of localeListeners) fn(); },
    /** @param {string} [sessionId] */
    banner: (sessionId) => mount("conversation.input.dock", sessionId),
    /** @param {string} [sessionId] */
    badge: (sessionId) => mount("conversation.session.header.utilities", sessionId),
    /** @param {string} [sessionId] */
    modeBanner: (sessionId) => mountById("conversation.input.dock", "wsl-env.session-mode-banner", sessionId),
    /** @param {string} [sessionId] */
    rowMark: (sessionId) => mountById("sidebar.session.row.trailing", "wsl-env.session-mode-row", sessionId),
    /** @param {string} [sessionId] */
    workspaceMark: (sessionId) => mountById("conversation.hero.workspace.mark", "wsl-env.workspace-mode", sessionId),
  };
};

test("the client module registers under the plugin id and injects the slots service", () => {
  const { definition, module: client } = loadClient();
  assert.equal(definition.id, "dsh-plugin-wsl-env");
  assert.deepEqual([...client.inject], ["slots"]);
});

test("apply occupies the panel, the dock warnings, the mode marks, and the overlay", () => {
  const { module: client } = loadClient();
  const harness = makeCtx();
  client.apply(harness.ctx);
  const specs = harness.registrations.map((entry) => entry.spec);
  assert.deepEqual(specs.map((spec) => spec.name), [
    "sidebar.panellist",
    "main",
    "conversation.input.dock",
    "conversation.input.dock",
    "conversation.session.header.utilities",
    "sidebar.session.row.trailing",
    "conversation.hero.workspace.mark",
    "shell.overlay",
    "shell.overlay",
    "conversation.chat.turnTail",
  ]);
  /** @param {string} name */
  const byName = (name) => specs.find((spec) => spec.name === name);
  assert.equal(byName("sidebar.panellist")?.id, "wsl-env");
  assert.equal(byName("sidebar.panellist")?.order, 25);
  assert.equal(byName("main")?.key, "wsl-env");
  assert.equal(byName("conversation.input.dock")?.id, "wsl-env.access-mode");
  assert.equal(byName("conversation.input.dock")?.order, 90);
  assert.deepEqual(
    specs.filter((spec) => spec.name === "conversation.input.dock").map((spec) => [spec.id, spec.order]),
    [["wsl-env.access-mode", 90], ["wsl-env.session-mode-banner", 91]],
    "the mode banner sits beside the host-mode access banner",
  );
  assert.equal(byName("conversation.session.header.utilities")?.id, "wsl-env.session-mode-badge");
  assert.equal(byName("conversation.session.header.utilities")?.order, 90);
  assert.ok(!specs.some((spec) => spec.id === "wsl-env.access-mode-badge"), "the old access-mode header badge is gone");
  assert.equal(byName("sidebar.session.row.trailing")?.id, "wsl-env.session-mode-row");
  assert.equal(byName("sidebar.session.row.trailing")?.order, 20);
  assert.equal(byName("conversation.hero.workspace.mark")?.id, "wsl-env.workspace-mode");
  assert.equal(byName("conversation.hero.workspace.mark")?.order, 80);
  assert.ok(!specs.some((spec) => spec.id === "wsl-remote-workspace-entry" || spec.key === "wsl-remote-workspace-entry"),
    "the plugin entry stays hidden until the old official Execution Host bundle is present");
  assert.equal(byName("shell.overlay")?.id, "wsl-access-choice");
  assert.equal(byName("shell.overlay")?.order, 100);
  const tail = specs.find((spec) => spec.name === "conversation.chat.turnTail");
  assert.equal(tail?.id, "wsl-env.windows-paths");
  assert.equal(tail?.order, 5);
  assert.deepEqual(
    specs.filter((spec) => spec.name === "shell.overlay").map((spec) => [spec.id, spec.order]),
    [["wsl-access-choice", 100], ["wsl-preset-consent", 110]],
  );
});

test("the official remote-workspace entry replaces the plugin entry only when createWorkspace exists", () => {
  const { module: client } = loadClient();
  const official = makeCtx({
    services: { "remote:execHostOption": { createWorkspace: async () => ({ ok: true }) } },
  });
  client.apply(official.ctx);
  /** @param {{ spec: any }} entry */
  const idOf = (entry) => entry.spec.id ?? entry.spec.key;
  assert.ok(official.registrations.some((entry) => idOf(entry) === "wsl-env"), "the WSL panel remains");
  assert.ok(!official.registrations.some((entry) => idOf(entry) === "wsl-remote-workspace-entry"), "both plugin entry seats withdraw");

  const older = makeCtx({
    services: { "remote:execHostOption": { list: async () => ({ ok: true, value: [] }) } },
  });
  client.apply(older.ctx);
  assert.equal(older.registrations.filter((entry) => idOf(entry) === "wsl-remote-workspace-entry").length, 2,
    "an older execHostOption without createWorkspace keeps the plugin fallback");
});

test("adding a WSL UNC workspace is converted to a Layer B placeholder", async () => {
  const { module: client, sandbox } = loadClient();
  /** @type {Array<{ path: string }>} */
  const created = [];
  sandbox.fetch = async (/** @type {string} */ url) => {
    if (url === "/api/wsl-env/migrations") {
      return new Response(JSON.stringify({ ok: true, defaultMode: "b", officialBundleAvailable: true, journal: null }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "/api/wsl-env/remote-workspaces") {
      return new Response(JSON.stringify({ path: "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\abc\\proj" }), { status: 201, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${String(url)}` }), { status: 500, headers: { "content-type": "application/json" } });
  };
  const workspaces = {
    list: { getSnapshot: () => ({ phase: "ready", items: [] }), subscribe: () => () => {} },
    create: async (/** @type {{ path: string }} */ input) => { created.push(input); return { workspaceId: "ws-new", path: input.path }; },
  };
  const harness = makeCtx({ services: { "remote:execHostOption": { createWorkspace: async () => ({ ok: true }) }, workspaces } });
  client.apply(harness.ctx);
  await harness.ctx.get("workspaces").create({ path: WSL });
  assert.equal(created.length, 1);
  assert.match(created[0]?.path ?? "", /client-ui-exec-host\\workspaces/u);

  created.length = 0;
  await harness.ctx.get("workspaces").create({ path: WINDOWS });
  assert.equal(created[0]?.path, WINDOWS, "non-WSL paths are untouched");
});

test("defaultMode a keeps the WSL UNC path", async () => {
  const { module: client, sandbox } = loadClient();
  /** @type {Array<{ path: string }>} */
  const created = [];
  sandbox.fetch = async (/** @type {string} */ url) => {
    if (url === "/api/wsl-env/migrations") {
      return new Response(JSON.stringify({ ok: true, defaultMode: "a", officialBundleAvailable: true, journal: null }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected ${String(url)}`);
  };
  const workspaces = {
    list: { getSnapshot: () => ({ phase: "ready", items: [] }), subscribe: () => () => {} },
    create: async (/** @type {{ path: string }} */ input) => { created.push(input); return { workspaceId: "ws-new", path: input.path }; },
  };
  const harness = makeCtx({ services: { "remote:execHostOption": { createWorkspace: async () => ({ ok: true }) }, workspaces } });
  client.apply(harness.ctx);
  await harness.ctx.get("workspaces").create({ path: WSL });
  assert.equal(created[0]?.path, WSL);
});

test("an unavailable official bundle keeps the WSL UNC path", async () => {
  const { module: client, sandbox } = loadClient();
  /** @type {Array<{ path: string }>} */
  const created = [];
  sandbox.fetch = async (/** @type {string} */ url) => {
    if (url === "/api/wsl-env/migrations") {
      return new Response(JSON.stringify({ ok: true, defaultMode: "b", officialBundleAvailable: false, journal: null }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected ${String(url)}`);
  };
  const workspaces = {
    list: { getSnapshot: () => ({ phase: "ready", items: [] }), subscribe: () => () => {} },
    create: async (/** @type {{ path: string }} */ input) => { created.push(input); return { workspaceId: "ws-new", path: input.path }; },
  };
  const harness = makeCtx({ services: { "remote:execHostOption": { createWorkspace: async () => ({ ok: true }) }, workspaces } });
  client.apply(harness.ctx);
  await harness.ctx.get("workspaces").create({ path: WSL });
  assert.equal(created[0]?.path, WSL);
});

test("a failed Layer B placeholder creation rejects instead of falling back to A", async () => {
  const { module: client, sandbox } = loadClient();
  /** @type {Array<{ path: string }>} */
  const created = [];
  sandbox.fetch = async (/** @type {string} */ url) => {
    if (url === "/api/wsl-env/migrations") {
      return new Response(JSON.stringify({ ok: true, defaultMode: "b", officialBundleAvailable: true, journal: null }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "/api/wsl-env/remote-workspaces") {
      return new Response(JSON.stringify({ error: "no WSL host is ready" }), { status: 503, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${String(url)}` }), { status: 500, headers: { "content-type": "application/json" } });
  };
  const workspaces = {
    list: { getSnapshot: () => ({ phase: "ready", items: [] }), subscribe: () => () => {} },
    create: async (/** @type {{ path: string }} */ input) => { created.push(input); return { workspaceId: "ws-new", path: input.path }; },
  };
  const harness = makeCtx({ services: { "remote:execHostOption": { createWorkspace: async () => ({ ok: true }) }, workspaces } });
  client.apply(harness.ctx);
  await assert.rejects(harness.ctx.get("workspaces").create({ path: WSL }), /no WSL host is ready/u);
  assert.equal(created.length, 0, "no Layer A workspace is created behind the failure");
});

test("a 404 migration status naming an unavailable bundle keeps the WSL UNC path", async () => {
  const { module: client, sandbox } = loadClient();
  /** @type {Array<{ path: string }>} */
  const created = [];
  /** @type {string[]} */
  const requests = [];
  sandbox.fetch = async (/** @type {string} */ url) => {
    requests.push(url);
    if (url === "/api/wsl-env/migrations") {
      return new Response(JSON.stringify({ ok: false, officialBundleAvailable: false, error: "workspace migration is unavailable" }), { status: 404, headers: { "content-type": "application/json" } });
    }
    if (url === "/api/wsl-env/remote-workspaces") {
      return new Response(JSON.stringify({ path: "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\abc\\proj" }), { status: 201, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected ${String(url)}`);
  };
  const workspaces = {
    list: { getSnapshot: () => ({ phase: "ready", items: [] }), subscribe: () => () => {} },
    create: async (/** @type {{ path: string }} */ input) => { created.push(input); return { workspaceId: "ws-new", path: input.path }; },
  };
  const harness = makeCtx({ services: { "remote:execHostOption": { createWorkspace: async () => ({ ok: true }) }, workspaces } });
  client.apply(harness.ctx);
  await harness.ctx.get("workspaces").create({ path: WSL });
  assert.equal(created[0]?.path, WSL, "the explicit unavailable bundle keeps Layer A");
  assert.equal(requests.includes("/api/wsl-env/remote-workspaces"), false, "no placeholder is requested");
});

test("a failed migration status request still converts to a placeholder", async () => {
  const { module: client, sandbox } = loadClient();
  /** @type {Array<{ path: string }>} */
  const created = [];
  /** @type {Array<{ url: string, init: any }>} */
  const requests = [];
  sandbox.fetch = async (/** @type {string} */ url, /** @type {any} */ init = {}) => {
    requests.push({ url, init });
    if (url === "/api/wsl-env/migrations") throw new Error("migration status is unreachable");
    if (url === "/api/wsl-env/remote-workspaces") {
      return new Response(JSON.stringify({ path: "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\abc\\proj" }), { status: 201, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected ${String(url)}`);
  };
  const workspaces = {
    list: { getSnapshot: () => ({ phase: "ready", items: [] }), subscribe: () => () => {} },
    create: async (/** @type {{ path: string }} */ input) => { created.push(input); return { workspaceId: "ws-new", path: input.path }; },
  };
  const harness = makeCtx({ services: { "remote:execHostOption": { createWorkspace: async () => ({ ok: true }) }, workspaces } });
  client.apply(harness.ctx);
  await harness.ctx.get("workspaces").create({ path: WSL });
  assert.match(created[0]?.path ?? "", /client-ui-exec-host\\workspaces/u, "the default remains Layer B");
  const entry = requests.find((request) => request.url === "/api/wsl-env/remote-workspaces");
  assert.ok(entry !== undefined, "the placeholder route is called");
  assert.deepEqual(JSON.parse(entry.init.body), { host: "wsl-Ubuntu", remoteCwd: "/home/you/proj" }, "the placeholder request names the distro and cwd");
});

test("an unparseable migration status still converts to a placeholder", async () => {
  const { module: client, sandbox } = loadClient();
  /** @type {Array<{ path: string }>} */
  const created = [];
  sandbox.fetch = async (/** @type {string} */ url) => {
    if (url === "/api/wsl-env/migrations") {
      return new Response("not json", { status: 200, headers: { "content-type": "text/plain" } });
    }
    if (url === "/api/wsl-env/remote-workspaces") {
      return new Response(JSON.stringify({ path: "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\abc\\proj" }), { status: 201, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected ${String(url)}`);
  };
  const workspaces = {
    list: { getSnapshot: () => ({ phase: "ready", items: [] }), subscribe: () => () => {} },
    create: async (/** @type {{ path: string }} */ input) => { created.push(input); return { workspaceId: "ws-new", path: input.path }; },
  };
  const harness = makeCtx({ services: { "remote:execHostOption": { createWorkspace: async () => ({ ok: true }) }, workspaces } });
  client.apply(harness.ctx);
  await harness.ctx.get("workspaces").create({ path: WSL });
  assert.match(created[0]?.path ?? "", /client-ui-exec-host\\workspaces/u, "the default remains Layer B");
});

test("a lowercase WSL UNC distro is converted and the client sends the original handle", async () => {
  const { module: client, sandbox } = loadClient();
  /** @type {Array<{ path: string }>} */
  const created = [];
  /** @type {Array<{ url: string, init: any }>} */
  const requests = [];
  sandbox.fetch = async (/** @type {string} */ url, /** @type {any} */ init = {}) => {
    requests.push({ url, init });
    if (url === "/api/wsl-env/migrations") {
      return new Response(JSON.stringify({ ok: true, defaultMode: "b", officialBundleAvailable: true, journal: null }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "/api/wsl-env/remote-workspaces") {
      return new Response(JSON.stringify({ path: "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\abc\\proj", host: "wsl-Ubuntu" }), { status: 201, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected ${String(url)}`);
  };
  const workspaces = {
    list: { getSnapshot: () => ({ phase: "ready", items: [] }), subscribe: () => () => {} },
    create: async (/** @type {{ path: string }} */ input) => { created.push(input); return { workspaceId: "ws-new", path: input.path }; },
  };
  const harness = makeCtx({ services: { "remote:execHostOption": { createWorkspace: async () => ({ ok: true }) }, workspaces } });
  client.apply(harness.ctx);
  await harness.ctx.get("workspaces").create({ path: "\\\\wsl.localhost\\ubuntu\\home\\you\\proj" });
  assert.match(created[0]?.path ?? "", /client-ui-exec-host\\workspaces/u);
  const entry = requests.find((request) => request.url === "/api/wsl-env/remote-workspaces");
  assert.ok(entry !== undefined, "the placeholder route is called for a lowercase distro");
  assert.deepEqual(JSON.parse(entry.init.body), { host: "wsl-ubuntu", remoteCwd: "/home/you/proj" }, "the client sends the UNC's original distro");
});

test("the remote-workspace distro dropdown paints its options with the app palette", async () => {
  const { module: client, sandbox } = loadClient();
  sandbox.fetch = async (/** @type {string} */ url) => {
    if (url === "/api/wsl-env/status") {
      return new Response(JSON.stringify({ distros: ["Ubuntu", "Debian"] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  };
  const harness = makeCtx({ services: { "remote:execHostOption": {} } });
  client.apply(harness.ctx);
  const entry = harness.registrations.find((candidate) => candidate.spec.name === "main" && candidate.spec.key === "wsl-remote-workspace-entry");
  assert.ok(entry !== undefined, "the fallback remote-workspace page registers");
  const element = entry.render({});
  assert.equal(typeof element?.type, "function");
  const mounted = mountComponent(element.type, element.props);
  try {
    await mounted.settle(20);
    const select = findElement(mounted.current(), (/** @type {any} */ candidate) => candidate?.type === "select");
    assert.ok(select !== undefined, "the installed distro list renders a select");
    assert.deepEqual(texts(select), ["Ubuntu", "Debian"]);
    const options = /** @type {any[]} */ (select.props.children).flat(Infinity).filter((/** @type {any} */ option) => option?.type === "option");
    assert.equal(options.length, 2);
    for (const option of options) {
      assert.equal(option.props.style.color, "var(--dsw-alias-label-primary, CanvasText)");
      assert.equal(option.props.style.backgroundColor, "var(--dsw-alias-bg-base, Canvas)");
    }
    const note = findElement(mounted.current(), (/** @type {any} */ candidate) => candidate?.props?.role === "note");
    assert.ok(note !== undefined, "the remote-workspace page renders its note");
    assert.equal(note.props.style.whiteSpace, "pre-line", "the note keeps its intentional paragraph break");
    assert.match(String(note.props.children), /\n本插件（WSL 桥，dsh-plugin-wsl-env）/u);
  } finally {
    mounted.unmount();
  }
});

test("the remote-workspace wizard shows runtime installation progress while preparing a distro", async () => {
  const { module: client, sandbox } = loadClient();
  /** @type {(response: Response) => void} */
  let releasePrepare = () => {};
  const prepareResponse = new Promise((resolve) => { releasePrepare = resolve; });
  /** @type {Array<{ url: string, init: any }>} */
  const requests = [];
  sandbox.fetch = async (/** @type {string} */ url, /** @type {any} */ init = {}) => {
    requests.push({ url, init });
    if (url === "/api/wsl-env/status") {
      return new Response(JSON.stringify({ distros: ["Debian"] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "/api/wsl-env/remote-workspaces/runtime") {
      return new Response(JSON.stringify({ runtime: [{ distro: "Debian", phase: "downloading", loadedBytes: 5 * 1048576, totalBytes: 10 * 1048576 }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "/api/wsl-env/remote-workspaces/prepare") return prepareResponse;
    return new Response(JSON.stringify({ error: "unexpected request" }), { status: 500, headers: { "content-type": "application/json" } });
  };
  const harness = makeCtx({ services: { "remote:execHostOption": {} } });
  client.apply(harness.ctx);
  const entry = harness.registrations.find((candidate) => candidate.spec.name === "main" && candidate.spec.key === "wsl-remote-workspace-entry");
  assert.ok(entry !== undefined, "the fallback remote-workspace page registers");
  const element = entry.render({});
  assert.equal(typeof element?.type, "function");
  const mounted = mountComponent(element.type, element.props);
  try {
    await mounted.settle(20);
    const input = findElement(mounted.current(), (/** @type {any} */ candidate) => candidate?.type === "input");
    assert.ok(input !== undefined, "the project directory input renders");
    input.props.onChange({ target: { value: "/home/andy/projects" } });
    await mounted.settle(20);
    click(mounted.current(), "创建并添加工作区");
    let shown = "";
    for (let round = 0; round < 20; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await mounted.settle(20);
      shown = texts(mounted.current()).join("\n");
      if (shown.includes("5.0 / 10.0 MB")) break;
    }
    assert.match(shown, /正在准备 WSL 运行环境/u);
    assert.match(shown, /正在准备 WSL 运行环境下载/u);
    assert.match(shown, /5\.0 \/ 10\.0 MB \(50%\)/u);
    const prepare = requests.find((request) => request.url === "/api/wsl-env/remote-workspaces/prepare");
    assert.ok(prepare !== undefined, "the wizard prepares the runtime before creating a workspace");
    assert.equal(prepare.init.method, "POST");
    assert.deepEqual(JSON.parse(prepare.init.body), { host: "wsl-Debian" });
    assert.equal(requests.some((request) => request.url === "/api/wsl-env/remote-workspaces"), false, "no placeholder is created before runtime preparation succeeds");
    releasePrepare(new Response(JSON.stringify({ error: "stop after progress" }), { status: 500, headers: { "content-type": "application/json" } }));
    await mounted.settle(20);
  } finally {
    mounted.unmount();
  }
});

test("the session-header menu posts a WSL workspace to the route the host registers", async () => {
  const { module: client, sandbox } = loadClient();
  /** @type {Array<{ url: string, init: any }>} */
  const requests = [];
  sandbox.fetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const harness = makeCtx({ sessions: { s1: { cwd: WSL } } });
  client.apply(harness.ctx);
  const menu = harness.menus[0];
  assert.ok(menu !== undefined, "the row registers one menu item");
  assert.equal(menu.id, "wsl-env.openInVSCode");
  assert.equal(menu.target, "sessionHeader");
  assert.equal(menu.order, 505);
  const items = menu.resolve({ sessionId: "s1" });
  assert.equal(items.length, 1, "a WSL workspace offers the item");
  const item = items[0];
  assert.ok(item !== undefined);
  assert.match(item.label, /VS Code/);
  await item.run();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, OPEN_IN_APP_PATH, "the client posts to the path the host row registers");
  assert.equal(requests[0]?.init.method, "POST");
  assert.equal(requests[0]?.init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(requests[0]?.init.body), { path: WSL });
});

test("the item is absent outside a WSL workspace and surfaces the route's error", async () => {
  const { module: client, sandbox } = loadClient();
  const harness = makeCtx({ sessions: { win: { cwd: WINDOWS }, bare: {} } });
  client.apply(harness.ctx);
  const menu = harness.menus[0];
  assert.ok(menu !== undefined);
  assert.equal(menu.resolve({ sessionId: "win" }).length, 0, "a Windows folder keeps the shipped menu");
  assert.equal(menu.resolve({ sessionId: "bare" }).length, 0, "a session without a workspace offers nothing");
  assert.equal(menu.resolve({ sessionId: "absent" }).length, 0);

  const wslHarness = makeCtx({ sessions: { s1: { cwd: WSL } } });
  client.apply(wslHarness.ctx);
  const wslMenu = wslHarness.menus[0];
  assert.ok(wslMenu !== undefined);
  const [item] = wslMenu.resolve({ sessionId: "s1" });
  assert.ok(item !== undefined);

  sandbox.fetch = async () => new Response(JSON.stringify({ error: "找不到 VS Code；可在 wsl-open-in-app 行配置 executable" }), { status: 502 });
  await assert.rejects(item.run(), /executable/, "the route's own message reaches the operator");

  sandbox.fetch = async () => new Response("not json", { status: 500 });
  await assert.rejects(item.run(), /HTTP 500/, "a body that is not JSON still names the status");
});

test("a newly added distro workspace raises the access prompt, an existing one does not", () => {
  const { module: client } = loadClient();
  const snapshot = { phase: "ready", items: [{ workspaceId: "w1", path: WINDOWS }] };
  const harness = makeCtx({ snapshot });
  client.apply(harness.ctx);
  const overlay = harness.registrations.find((entry) => entry.spec.name === "shell.overlay");
  assert.ok(overlay !== undefined);
  const render = overlay.render;
  assert.equal(typeof render, "function");
  /** @returns {any} the prompt element, or null when nothing is pending. */
  const renderPrompt = () => {
    const element = render({});
    return element.type(element.props);
  };
  assert.equal(renderPrompt(), null, "the startup catalog is the baseline");

  snapshot.items.push({ workspaceId: "w2", path: WSL });
  harness.fireWorkspace();
  const dialog = renderPrompt();
  assert.ok(dialog !== null && dialog !== undefined, "a new distro workspace is asked about");
  const panel = findElement(dialog, (element) => element.props?.role === "dialog");
  assert.ok(panel !== undefined, "the prompt is an accessible dialog");
  assert.ok(texts(dialog).some((text) => text === WSL), "the prompt names the workspace");
});

test("a distro workspace that is open at startup is never asked about, in a WSL-only catalog too", () => {
  // The other half of the baseline: startup restoration of a distro workspace,
  // with no Windows folder beside it — the catalog a WSL-first user has.
  const { module: client } = loadClient();
  const added = "\\\\wsl.localhost\\Ubuntu\\srv\\app";
  const snapshot = { phase: "ready", items: [{ workspaceId: "w1", path: WSL }] };
  const harness = makeCtx({ snapshot });
  client.apply(harness.ctx);
  const overlay = harness.registrations.find((entry) => entry.spec.name === "shell.overlay");
  assert.ok(overlay !== undefined);
  const render = overlay.render;
  /** @returns {any} the prompt element, or null when nothing is pending. */
  const renderPrompt = () => {
    const element = render({});
    return element.type(element.props);
  };
  assert.equal(renderPrompt(), null, "a restored distro workspace is the baseline on its own");
  // The same catalog reported again — a Windows folder joined, and the order
  // changed — brings no new distro workspace.
  snapshot.items.push({ workspaceId: "w0", path: WINDOWS });
  snapshot.items.reverse();
  harness.fireWorkspace();
  assert.equal(renderPrompt(), null, "a reordered catalog with one more Windows folder asks nothing");
  snapshot.items.push({ workspaceId: "w2", path: added });
  harness.fireWorkspace();
  const dialog = renderPrompt();
  assert.ok(dialog !== null && dialog !== undefined, "the distro workspace added later is asked about");
  assert.ok(texts(dialog).some((text) => text === added), "and it is that workspace the prompt names");
  assert.equal(texts(dialog).some((text) => text === WSL), false, "not the one that was already open");
});

test("a newly added Windows workspace never raises the prompt", () => {
  const { module: client } = loadClient();
  const snapshot = { phase: "ready", items: [{ workspaceId: "w1", path: WINDOWS }] };
  const harness = makeCtx({ snapshot });
  client.apply(harness.ctx);
  const overlay = harness.registrations.find((entry) => entry.spec.name === "shell.overlay");
  assert.ok(overlay !== undefined);
  const render = overlay.render;
  snapshot.items.push({ workspaceId: "w3", path: "C:\\Users\\you\\other" });
  harness.fireWorkspace();
  const element = render({});
  assert.equal(element.type(element.props), null, "a Windows folder keeps its own environment");
});

test("the host-mode reminder stays hidden when the environment is right or unknown", async () => {
  for (const scenario of [
    { name: "the WSL preset", summary: { cwd: WSL }, preset: "wsl" },
    { name: "a Windows workspace", summary: { cwd: WINDOWS }, preset: "standard" },
    { name: "an empty projection", summary: { cwd: WSL }, preset: "" },
    { name: "an absent projection", summary: { cwd: WSL }, preset: null },
    { name: "a subagent", summary: { cwd: WSL, origin: "subagent" }, preset: "standard" },
    { name: "a configured custom target", summary: { cwd: WSL }, preset: "linux", target: "linux" },
    { name: "an experimental preset bound to a WSL host", summary: { cwd: WSL }, preset: "wsl-exec-host", execHost: { id: "wsl-Ubuntu", cwd: "/home/you/proj" } },
    { name: "another preset bound to a WSL host", summary: { cwd: WSL }, preset: "standard", execHost: { id: "wsl-Ubuntu", cwd: "/home/you/proj" } },
  ]) {
    const harness = accessHarness(scenario);
    const banner = harness.banner();
    await banner.settle();
    assert.equal(banner.current(), null, `${scenario.name} must not warn`);
    banner.unmount();
  }
});

test("an unbound exec-host preset explains why it still runs on the host", async () => {
  const harness = accessHarness({ summary: { cwd: WSL, blank: true }, preset: "wsl-exec-host" });
  const banner = harness.banner();
  await banner.settle();
  const tree = banner.current();
  const shown = texts(tree).join("\n");
  assert.match(shown, /Windows 宿主模式/);
  assert.match(shown, /标准模式（WSL）/);
  assert.doesNotMatch(shown, /实验/u);
  assert.match(shown, /无法绑定到这个旧版 WSL 工作区/);
  click(tree, "切换为 WSL 模式");
  harness.projection.value = "wsl";
  await banner.settle();
  assert.deepEqual(harness.selects, [["s1", "wsl"]], "the offered switch targets the configured WSL preset");
  assert.equal(banner.current(), null);
  banner.unmount();

  const collapsed = accessHarness({ summary: { cwd: WSL }, preset: "wsl-exec-host" });
  memoryStorage(collapsed.sandbox);
  const reminder = collapsed.banner();
  await reminder.settle();
  const reminderShown = texts(reminder.current()).join("\n");
  assert.match(reminderShown, /无法绑定到这个旧版 WSL 工作区/);
  assert.match(reminderShown, /预设已锁定/);
  assert.doesNotMatch(reminderShown, /本会话已固定为宿主模式/, "a started experimental-preset session names its locked preset, not a fictional host preset");
  click(reminder.current(), "收起");
  await reminder.settle();
  const badge = collapsed.badge();
  await badge.settle();
  assert.equal(texts(badge.current()).join(""), "环境不可用", "the header now carries the persistent mode chip, not the old host-mode badge");
  badge.unmount();
  reminder.unmount();
});

test("a non-WSL exec-host binding still counts as host mode", async () => {
  const harness = accessHarness({ summary: { cwd: WSL }, preset: "standard", execHost: { id: "build-box", cwd: "/srv/app" } });
  const banner = harness.banner();
  await banner.settle();
  assert.notEqual(banner.current(), null, "only a WSL execution host satisfies the reminder");
  banner.unmount();
});

test("the reminder names the host environment and offers the fix that applies", async () => {
  const blank = accessHarness({ summary: { cwd: WSL, blank: true } });
  const banner = blank.banner();
  await banner.settle();
  const tree = banner.current();
  const shown = texts(tree).join("\n");
  assert.match(shown, /Windows 宿主模式/);
  assert.match(shown, /PowerShell/, "the command surface is named");
  assert.match(shown, /9p/, "the file share is named");
  assert.match(shown, /Ubuntu/, "the distro is named");
  assert.ok(buttonOf(tree, "切换为 WSL 模式") !== undefined, "a blank session can be switched in place");
  assert.ok(buttonOf(tree, "收起") !== undefined);
  banner.unmount();

  const started = accessHarness({ summary: { cwd: WSL, blank: false }, paths: [WSL] });
  const startedBanner = started.banner();
  await startedBanner.settle();
  const startedTree = startedBanner.current();
  assert.match(texts(startedTree).join("\n"), /该目录记录为“Windows 访问”/, "the record is named");
  assert.equal(buttonOf(startedTree, "切换为 WSL 模式"), undefined, "a session with history cannot switch");
  assert.ok(buttonOf(startedTree, "以后用 WSL 打开") !== undefined, "but the record can be corrected");
  startedBanner.unmount();

  const fixed = accessHarness({ summary: { cwd: WSL, blank: false }, paths: [] });
  const fixedBanner = fixed.banner();
  await fixedBanner.settle();
  assert.match(texts(fixedBanner.current()).join("\n"), /本会话已固定为宿主模式/, "the durable fix is named");
  fixedBanner.unmount();

  const sibling = accessHarness({ summary: { cwd: WSL, blank: false }, paths: [`${WSL}-other`] });
  const siblingBanner = sibling.banner();
  await siblingBanner.settle();
  const siblingTree = siblingBanner.current();
  assert.doesNotMatch(texts(siblingTree).join("\n"), /该目录记录为/, "a sibling directory is not this workspace");
  assert.equal(buttonOf(siblingTree, "以后用 WSL 打开"), undefined);
  siblingBanner.unmount();
});

test("a blank session switches to the configured preset and unrecords the directory", async () => {
  const harness = accessHarness({ summary: { cwd: WSL, blank: true }, paths: [WSL] });
  const banner = harness.banner();
  await banner.settle();
  click(banner.current(), "切换为 WSL 模式");
  harness.projection.value = "wsl";
  await banner.settle();
  assert.deepEqual(harness.selects, [["s1", "wsl"]], "the switch targets the configured preset");
  assert.equal(harness.updates.length, 1, "exactly one settings write");
  assert.equal(harness.updates[0]?.ns, "auto-preset");
  assert.deepEqual(
    [...(/** @type {string[]} */ (harness.updates[0]?.patch.windowsWorkspaces ?? []))],
    [],
    "the Windows-access record no longer names the workspace",
  );
  assert.equal(harness.updates[0]?.revision, 7, "the write carries the revision it read");
  assert.equal(banner.current(), null, "the projection flip unmounts the reminder");
  banner.unmount();
});

test("a custom target preset is the one offered and written", async () => {
  const harness = accessHarness({ summary: { cwd: WSL, blank: true }, target: "linux" });
  const banner = harness.banner();
  await banner.settle();
  assert.notEqual(banner.current(), null, "a non-WSL target still warns");
  click(banner.current(), "切换为 WSL 模式");
  await banner.settle();
  assert.deepEqual(harness.selects, [["s1", "linux"]], "the settings row's preset is the target");
  banner.unmount();
});

test("a refused switch keeps the reminder visible and says why", async () => {
  const harness = accessHarness({ summary: { cwd: WSL, blank: true } });
  harness.failSwitch("preset 已锁定");
  const banner = harness.banner();
  await banner.settle();
  click(banner.current(), "切换为 WSL 模式");
  await banner.settle();
  const shown = texts(banner.current()).join("\n");
  assert.match(shown, /切换失败/);
  assert.match(shown, /preset 已锁定/, "the host's reason reaches the operator");
  assert.ok(buttonOf(banner.current(), "切换为 WSL 模式") !== undefined, "the action stays available");
  banner.unmount();
});

test("collapsing the host-mode warning stays collapsed for that session and a new session asks again", async () => {
  const harness = accessHarness({ summary: { cwd: WSL, blank: false }, paths: [WSL] });
  const store = memoryStorage(harness.sandbox);
  harness.setModeSnapshot(modeSnapshot({
    sessions: [modeSession({ type: "windows-access", repair: { needed: false, targetAvailable: false, state: "none" } })],
  }));
  const banner = harness.banner();
  await banner.settle();
  assert.notEqual(banner.current(), null);
  click(banner.current(), "收起");
  await banner.settle();
  assert.equal(store.get("wsl-env.access-mode.dismissed:s1"), "1");
  assert.equal(banner.current(), null, "the dock warning is collapsed");
  banner.unmount();

  const badge = harness.badge();
  await badge.settle();
  assert.equal(texts(badge.current()).join(""), "在 Windows 中打开", "the persistent header mode badge survives collapsing");
  badge.unmount();

  const fresh = harness.banner("s2");
  await fresh.settle();
  assert.notEqual(fresh.current(), null, "a new session asks again");
  fresh.unmount();
});

test("a pending mode repair suppresses the old host-mode warning", async () => {
  const harness = accessHarness({ summary: { cwd: WSL, blank: false }, paths: [WSL] });
  harness.setModeSnapshot(modeSnapshot({
    sessions: [modeSession({
      type: "legacy-wsl-b",
      repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" },
    })],
  }));
  const banner = harness.banner();
  await banner.settle();
  assert.equal(banner.current(), null, "the mode banner owns the pending conversion instead of the old warning");
  banner.unmount();
});

test("the mode badge shows the session type, workspace mode, mismatch and noteworthy migration", async () => {
  const harness = accessHarness({ locale: "en", summary: { cwd: WSL, blank: false }, preset: "wsl" });
  harness.setModeSnapshot(modeSnapshot({
    workspaces: [modeWorkspace({ mode: "wsl-b", migration: { state: "migrated" } })],
    sessions: [modeSession({
      type: "legacy-wsl-b",
      workspaceId: "w-1",
      workspaceMode: "wsl-b",
      workspaceMigration: { state: "migrated" },
      mismatch: true,
    })],
  }));
  const badge = harness.badge();
  await badge.settle();
  const shown = texts(badge.current()).join(" ");
  assert.match(shown, /Switching to WSL/);
  assert.match(shown, /\bWSL\b/);
  assert.match(shown, /Legacy workspace/);
  assert.equal(shown.includes("Upgraded"), false, "migrated state stays out of daily header chips");
  const title = String(badge.current()?.props?.title ?? "");
  assert.match(title, /Switching to WSL/);
  assert.match(title, /Legacy workspace/);
  assert.equal(harness.modeRequests.filter((request) => request.url.endsWith("/repair")).length, 0, "a healthy entry never repairs");
  badge.unmount();
});

test("the mode badge reports loading and unavailable states", async () => {
  const harness = accessHarness({ locale: "en" });
  harness.setModeSnapshot(modeSnapshot());
  const badge = harness.badge();
  assert.equal(texts(badge.current()).join(""), "Checking environment", "the first render is the loading chip");
  await badge.settle();
  assert.equal(texts(badge.current()).join(""), "Environment unavailable", "a ready snapshot without the session is unavailable");
  badge.unmount();

  const broken = accessHarness({ locale: "en" });
  broken.setModeSnapshot("error");
  const failed = broken.badge();
  await failed.settle();
  assert.equal(texts(failed.current()).join(""), "Environment unavailable", "a failed snapshot is unavailable");
  failed.unmount();
});

test("quiet Windows sessions hide mode chrome and healthy WSL shows one concise chip", async () => {
  const win = accessHarness({ locale: "en", summary: { cwd: "C:\\proj", blank: false }, preset: "standard" });
  win.setModeSnapshot(modeSnapshot({
    workspaces: [modeWorkspace({ workspaceId: "w-win", title: "win", mode: "windows", migration: { state: "not-applicable" } })],
    sessions: [modeSession({ sessionId: "s1", workspaceId: "w-win", type: "windows", workspaceMode: "windows", workspaceMigration: { state: "not-applicable" } })],
  }));
  const winBadge = win.badge();
  const winRow = win.rowMark();
  const winMark = win.workspaceMark();
  await winBadge.settle();
  await winRow.settle();
  await winMark.settle();
  assert.equal(winBadge.current(), null, "a healthy Windows session hides the header badge");
  assert.equal(winRow.current(), null, "a healthy Windows session hides the sidebar mark");
  assert.equal(winMark.current(), null, "a healthy Windows workspace hides the hero mark");
  winBadge.unmount();
  winRow.unmount();
  winMark.unmount();

  const wsl = accessHarness({ locale: "en", summary: { cwd: WSL, blank: false }, preset: "wsl-exec-host" });
  wsl.setModeSnapshot(modeSnapshot({
    workspaces: [modeWorkspace({ workspaceId: "w-wsl", title: "proj", mode: "wsl-b", migration: { state: "not-needed" } })],
    sessions: [modeSession({ sessionId: "s1", workspaceId: "w-wsl", type: "wsl-b", workspaceMode: "wsl-b", workspaceMigration: { state: "not-needed" } })],
  }));
  const wslBadge = wsl.badge();
  const wslRow = wsl.rowMark();
  const wslMark = wsl.workspaceMark();
  await wslBadge.settle();
  await wslRow.settle();
  await wslMark.settle();
  assert.deepEqual(texts(wslBadge.current()), ["WSL"], "a healthy WSL session shows exactly one WSL chip");
  assert.equal(texts(wslRow.current()).join(""), "WSL", "a healthy WSL row shows WSL");
  assert.equal(texts(wslMark.current()).join(""), "WSL", "a healthy WSL workspace mark shows WSL");
  wslBadge.unmount();
  wslRow.unmount();
  wslMark.unmount();
});

test("the panel hides the migration card for clean new users while keeping the folded environment details", async () => {
  const harness = accessHarness({ locale: "en" });
  harness.setModeSnapshot(modeSnapshot({
    workspaces: [modeWorkspace({ workspaceId: "w-1", title: "proj", mode: "wsl-b", migration: { state: "not-needed" } })],
    sessions: [modeSession({ sessionId: "s-1", type: "wsl-b" })],
  }));
  harness.sandbox.fetch = async (/** @type {string} */ input) => {
    const url = String(input);
    if (url.startsWith("/api/wsl-env/status")) return jsonReply({ distros: [], cached: [], running: [] });
    if (url === "/api/wsl-env/migrations") {
      return jsonReply({ ok: true, defaultMode: "b", autoMigrate: true, officialBundleAvailable: true, journal: null });
    }
    return jsonReply({ status: "current", installed: "0.41.0", running: "0.41.0", checkedAt: 1 });
  };
  const element = harness.slotOf("main").render({});
  const panel = mountComponent(element.type, element.props);
  await panel.settle(40);
  const tree = panel.current();
  assert.equal(
    findElement(tree, (entry) => entry.props?.title === "Legacy WSL workspace upgrade"),
    undefined,
    "clean new users never see the migration card",
  );
  const details = findElement(tree, (entry) => entry.type === "details" && texts(entry).some((text) => text.includes("Advanced: workspace and session environments")));
  assert.ok(details !== undefined, "environment details stay accessible inside a folded details block");
  const shown = texts(details).join("\n");
  assert.ok(shown.includes("proj — WSL"), "not-needed migration state is omitted from the overview row");
  assert.equal(shown.includes("No upgrade needed"), false, "no-op migration text is suppressed");
  panel.unmount();
});

test("the mode marks hide when the snapshot has no matching entries", async () => {
  const harness = accessHarness({ locale: "en" });
  harness.setModeSnapshot(modeSnapshot());
  const row = harness.rowMark();
  await row.settle();
  assert.equal(row.current(), null, "no matching session hides the row mark");
  row.unmount();
  const mark = harness.workspaceMark();
  await mark.settle();
  assert.equal(mark.current(), null, "no matching workspace hides the workspace mark");
  mark.unmount();
});

test("only the mode badge auto-repairs; row and workspace marks only read the snapshot", async () => {
  const harness = accessHarness({ locale: "en", summary: { cwd: WSL, blank: false }, preset: "wsl" });
  harness.setModeSnapshot(modeSnapshot({
    workspaces: [modeWorkspace({
      mode: "mixed",
      tags: ["multi-directory", "bundle-unavailable"],
      migration: { state: "pending" },
    })],
    sessions: [modeSession({
      type: "legacy-wsl-b",
      workspaceId: "w-1",
      workspaceMode: "mixed",
      workspaceMigration: { state: "pending" },
      repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending", from: "standard" },
    })],
  }));
  const row = harness.rowMark();
  await row.settle();
  assert.equal(texts(row.current()).join(""), "→WSL");
  const mark = harness.workspaceMark();
  await mark.settle();
  assert.equal(texts(mark.current()).join(""), "Mixed folders · Upgrade pending · Multiple folders · Execution Host bundle unavailable");
  assert.equal(harness.modeRequests.filter((request) => request.url.endsWith("/repair")).length, 0, "row/workspace mounts never repair");
  row.unmount();
  mark.unmount();

  const badge = harness.badge();
  await badge.settle();
  assert.equal(harness.modeRequests.filter((request) => request.url.endsWith("/repair")).length, 1, "the current-session badge triggers exactly one repair");
  assert.match(texts(badge.current()).join(" "), /Switching to WSL/);
  badge.unmount();
});

test("the mode banner explains every repair and migration state", async () => {
  /** @type {Array<{ name: string, snapshot: Record<string, unknown>, text: string, repairs: number, retry?: boolean }>} */
  const scenarios = [
    {
      name: "policy unavailable",
      snapshot: modeSnapshot({ policyAvailable: false, sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" } })] }),
      text: "Access policy is unavailable; legacy sessions will not be repaired automatically.",
      repairs: 0,
    },
    {
      name: "seam unavailable",
      snapshot: modeSnapshot({ repairSeam: { state: "inactive", reason: "test" }, sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" } })] }),
      text: "This host version does not support automatic legacy-session repair.",
      repairs: 0,
    },
    {
      name: "automatic repair off",
      snapshot: modeSnapshot({ autoRepair: false, sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" } })] }),
      text: "Automatic repair is off; legacy sessions keep their current setting.",
      repairs: 0,
    },
    {
      name: "B unavailable",
      snapshot: modeSnapshot({ officialBundleAvailable: false, sessions: [modeSession({ type: "wsl-b" })] }),
      text: "WSL environment is unavailable: enable the official Execution Host bundle.",
      repairs: 0,
    },
    {
      name: "repair failed",
      snapshot: modeSnapshot({ sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "failed" } })] }),
      text: "Legacy session repair failed; you can retry the conversion.",
      repairs: 1,
      retry: true,
    },
    {
      name: "repair pending",
      snapshot: modeSnapshot({ sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" } })] }),
      text: "This legacy session will switch to WSL when opened.",
      repairs: 1,
    },
    {
      name: "mode mismatch",
      snapshot: modeSnapshot({
        workspaces: [modeWorkspace()],
        sessions: [modeSession({
          type: "wsl-a",
          workspaceId: "w-1",
          workspaceMode: "wsl-b",
          mismatch: true,
        })],
      }),
      text: "This session continues on legacy WSL; new sessions in this workspace use WSL.",
      repairs: 0,
    },
    {
      name: "converted legacy session",
      snapshot: modeSnapshot({
        sessions: [modeSession({
          type: "wsl-a",
          repair: { needed: false, target: "wsl-a", targetAvailable: true, state: "converted" },
        })],
      }),
      text: "This legacy session was switched to WSL (legacy); history is preserved.",
      repairs: 0,
    },
    {
      name: "migration failed",
      snapshot: modeSnapshot({
        workspaces: [modeWorkspace({ migration: { state: "failed" } })],
        sessions: [modeSession({ workspaceId: "w-1", workspaceMode: "wsl-b", workspaceMigration: { state: "failed" } })],
      }),
      text: "Legacy workspace upgrade failed; see the WSL Environment panel.",
      repairs: 0,
    },
    {
      name: "migration pending",
      snapshot: modeSnapshot({
        workspaces: [modeWorkspace({ migration: { state: "pending" } })],
        sessions: [modeSession({ workspaceId: "w-1", workspaceMode: "wsl-b", workspaceMigration: { state: "pending" } })],
      }),
      text: "Legacy workspace upgrade is pending.",
      repairs: 0,
    },
  ];
  for (const scenario of scenarios) {
    const harness = accessHarness({ locale: "en", summary: { cwd: WSL }, preset: "wsl" });
    harness.setModeSnapshot(scenario.snapshot);
    const banner = harness.modeBanner();
    await banner.settle();
    const tree = banner.current();
    assert.ok(tree !== null && tree !== undefined, `${scenario.name}: the banner appears`);
    const shown = texts(tree).join("\n");
    assert.ok(shown.includes(scenario.text), `${scenario.name}: shows "${scenario.text}" but showed "${shown}"`);
    assert.ok(buttonOf(tree, "Collapse") !== undefined, `${scenario.name}: the banner can be collapsed`);
    if (scenario.retry === true) assert.ok(buttonOf(tree, "Retry conversion") !== undefined, `${scenario.name}: offers the retry`);
    else assert.equal(buttonOf(tree, "Retry conversion"), undefined, `${scenario.name}: offers no retry`);
    assert.equal(
      harness.modeRequests.filter((request) => request.url.endsWith("/repair")).length,
      scenario.repairs,
      `${scenario.name}: repair attempts`,
    );
    banner.unmount();
  }
});

test("the mode banner stays silent for a healthy session and collapses on demand", async () => {
  const healthy = accessHarness({ locale: "en", summary: { cwd: WSL }, preset: "wsl" });
  healthy.setModeSnapshot(modeSnapshot({ sessions: [modeSession()] }));
  const quiet = healthy.modeBanner();
  await quiet.settle();
  assert.equal(quiet.current(), null, "a healthy session shows no mode banner");
  quiet.unmount();

  const harness = accessHarness({ locale: "en", summary: { cwd: WSL }, preset: "wsl" });
  harness.setModeSnapshot(modeSnapshot({
    autoRepair: false,
    sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" } })],
  }));
  const banner = harness.modeBanner();
  await banner.settle();
  assert.notEqual(banner.current(), null);
  click(banner.current(), "Collapse");
  await banner.settle();
  assert.equal(banner.current(), null, "Collapse hides the mode banner");
  banner.unmount();
});

test("the mode banner retries a failed conversion on demand", async () => {
  const harness = accessHarness({ locale: "en", summary: { cwd: WSL }, preset: "wsl" });
  harness.setModeSnapshot(modeSnapshot({
    sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "failed" } })],
  }));
  const banner = harness.modeBanner();
  await banner.settle();
  assert.equal(harness.modeRequests.filter((request) => request.url.endsWith("/repair")).length, 1, "auto repair attempted once on mount");
  const retry = buttonOf(banner.current(), "Retry conversion");
  assert.ok(retry !== undefined, "the failed banner offers a retry");
  retry.props.onClick();
  await banner.settle();
  assert.equal(harness.modeRequests.filter((request) => request.url.endsWith("/repair")).length, 2, "the retry button posts again");
  banner.unmount();
});

test("a started session can drop the recorded Windows-access directory", async () => {
  const legacy = "\\\\wsl.localhost\\Ubuntu\\home\\you\\legacy";
  const harness = accessHarness({ summary: { cwd: WSL, blank: false }, paths: [legacy, WSL] });
  const banner = harness.banner();
  await banner.settle();
  click(banner.current(), "以后用 WSL 打开");
  await banner.settle();
  assert.equal(harness.updates.length, 1, "exactly one settings write");
  assert.equal(harness.updates[0]?.ns, "auto-preset");
  assert.deepEqual(
    [...(/** @type {string[]} */ (harness.updates[0]?.patch.windowsWorkspaces ?? []))],
    [legacy],
    "only this workspace leaves the record",
  );
  assert.equal(harness.updates[0]?.revision, 7);
  assert.match(texts(banner.current()).join("\n"), /已记录/);
  assert.equal(buttonOf(banner.current(), "以后用 WSL 打开"), undefined, "the action is spent");
  banner.unmount();
});

test("the reminder fails visible when the settings record is unavailable", async () => {
  const harness = accessHarness({ summary: { cwd: WSL, blank: true }, settings: false });
  const banner = harness.banner();
  await banner.settle();
  assert.notEqual(banner.current(), null, "a missing record warns instead of guessing");
  assert.ok(buttonOf(banner.current(), "切换为 WSL 模式") !== undefined);
  banner.unmount();
});

test("the panel lists the recorded Windows-access directories", async () => {
  const legacy = "\\\\wsl.localhost\\Ubuntu\\home\\you\\legacy";
  const harness = accessHarness({ paths: [WSL, legacy] });
  harness.sandbox.fetch = async () => new Response(JSON.stringify({
    distros: [],
    cached: [],
    running: [],
  }), { status: 200, headers: { "content-type": "application/json" } });
  const main = harness.slotOf("main");
  const element = main.render({});
  assert.equal(typeof element?.type, "function", "the main slot renders the panel");
  const panel = mountComponent(element.type, element.props);
  await panel.settle(40);
  const tree = panel.current();
  assert.ok(
    findElement(tree, (entry) => entry.props?.title === "Windows 访问工作区") !== undefined,
    "the audit card is present",
  );
  const shown = texts(tree).join("\n");
  assert.ok(shown.includes(WSL), "the recorded workspace is listed");
  assert.ok(shown.includes(legacy), "every recorded directory is listed");
  panel.unmount();
});

test("the panel clears one stored verdict and then all of them", async () => {
  const harness = accessHarness({});
  /** @type {Array<{ url: string, method: string }>} */
  const calls = [];
  /** One stored verdict, complete enough for the row summary. */
  const view = (/** @type {string} */ distro) => ({
    distro,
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
  });
  harness.sandbox.fetch = async (/** @type {string} */ input, /** @type {{ method?: string }} */ init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push({ url, method });
    if (method === "DELETE") {
      return new Response(JSON.stringify(url.includes("distro=") ? { cleared: 1, distro: "Ubuntu" } : { cleared: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("/api/wsl-env/status")) {
      return new Response(JSON.stringify({
        distros: ["Ubuntu", "Debian"],
        cached: [view("Ubuntu"), view("Debian")],
        running: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ status: "current", installed: "0.26.4", running: "0.26.4", checkedAt: 1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const main = harness.slotOf("main");
  const element = main.render({});
  assert.equal(typeof element?.type, "function", "the main slot renders the panel");
  const panel = mountComponent(element.type, element.props);
  await panel.settle(40);
  assert.equal(buttonOf(panel.current(), "清除")?.props?.disabled, false, "a checked row offers clear");
  assert.equal(buttonOf(panel.current(), "清除全部")?.props?.disabled, false, "the card offers clear-all");
  click(panel.current(), "清除");
  await panel.settle(40);
  let shown = texts(panel.current()).join("\n");
  assert.match(shown, /已清除 Ubuntu 的检测结果/u);
  assert.ok(
    calls.some((entry) => entry.method === "DELETE" && entry.url === "/api/wsl-env/status?distro=Ubuntu"),
    "the row clear names its distro",
  );
  assert.ok(buttonOf(panel.current(), "清除") !== undefined, "Debian keeps its clear action");
  click(panel.current(), "清除全部");
  await panel.settle(40);
  shown = texts(panel.current()).join("\n");
  assert.match(shown, /已清除全部检测结果（1 项）/u);
  assert.ok(
    calls.some((entry) => entry.method === "DELETE" && entry.url === "/api/wsl-env/status"),
    "clear-all does not name a distro",
  );
  assert.equal(buttonOf(panel.current(), "清除"), undefined, "no row has a verdict left");
  assert.equal(buttonOf(panel.current(), "清除全部")?.props?.disabled, true, "clear-all is disabled without results");
  assert.equal((shown.match(/尚未检查：选择快速检查或完整诊断/g) ?? []).length, 2, "both rows return to the unchecked state");
  panel.unmount();
});

test("the panel shows the plugin version and upgrades after a click", async () => {
  const harness = accessHarness({});
  /** @type {Array<{ url: string, method: string }>} */
  const calls = [];
  harness.sandbox.fetch = async (/** @type {string} */ input, /** @type {{ method?: string }} */ init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push({ url, method });
    if (url.startsWith("/api/wsl-env/plugin-update")) {
      if (method === "POST") {
        return new Response(JSON.stringify({
          updated: true,
          application: "applied",
          from: "0.26.4",
          to: "0.27.0",
          step: "install",
          installed: "0.27.0",
          running: "0.26.4",
          checkedAt: 5,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        installed: "0.26.4",
        running: "0.26.4",
        status: "available",
        checkedAt: 1,
        cached: false,
        updateSupported: true,
        canUpdate: true,
        latest: {
          version: "0.27.0",
          tags: ["latest"],
          prerelease: false,
          bundle: true,
          publishedAt: "2026-11-19T00:00:00.000Z",
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ distros: [], cached: [], running: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const main = harness.slotOf("main");
  const element = main.render({});
  const panel = mountComponent(element.type, element.props);
  await panel.settle(40);
  const shown = texts(panel.current()).join("\n");
  assert.match(shown, /dsh-plugin-wsl-env/u);
  assert.match(shown, /已安装 0\.26\.4/u);
  assert.match(shown, /插件新版本 0\.27\.0 可用/u, "the update reminder is visible");
  assert.ok(buttonOf(panel.current(), "一键升级") !== undefined);
  click(panel.current(), "一键升级");
  await panel.settle(40);
  assert.ok(
    calls.some((entry) => entry.method === "POST" && entry.url.startsWith("/api/wsl-env/plugin-update")),
    "the click posts to the upgrade route",
  );
  assert.match(texts(panel.current()).join("\n"), /已升级到 0\.27\.0/u);
  panel.unmount();
});

test("the panel shows workspace migration status and retries skipped and failed items", async () => {
  const harness = accessHarness({});
  harness.setModeSnapshot(modeSnapshot({
    workspaces: [
      modeWorkspace({ workspaceId: "ws-1", title: "project", mode: "wsl-b", migration: { state: "skipped" } }),
    ],
    sessions: [
      modeSession({ sessionId: "s-1", type: "wsl-b" }),
      modeSession({
        sessionId: "s-2",
        type: "legacy-wsl-b",
        repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" },
      }),
    ],
  }));
  const before = [{ kind: "dir", path: WSL }];
  /** @type {Record<string, { workspaceId: string, environmentId: string, title: string, before: { kind: string, path: string }[], state: string, reason?: string, updatedAt: string }>} */
  const entries = {
    "ws-1": {
      workspaceId: "ws-1",
      environmentId: "env-1",
      title: "project",
      before,
      state: "skipped",
      reason: "expected one directory resource, found 2",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
    "ws-2": {
      workspaceId: "ws-2",
      environmentId: "env-2",
      title: "failed-project",
      before,
      state: "failed",
      reason: "cannot create the placeholder",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
    "ws-3": {
      workspaceId: "ws-3",
      environmentId: "env-3",
      title: "migrated-project",
      before,
      state: "migrated",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
  };
  const status = () => ({
    ok: true,
    defaultMode: "b",
    autoMigrate: true,
    officialBundleAvailable: true,
    journal: {
      version: 1,
      migrationVersion: 1,
      startedAt: "2026-12-24T00:00:00.000Z",
      entries,
    },
  });
  /** @type {Array<{ url: string, method: string, body: unknown }>} */
  const calls = [];
  harness.sandbox.fetch = async (/** @type {string} */ input, /** @type {{ method?: string, body?: string }} */ init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url === "/api/wsl-env/migrations/retry") {
      for (const id of body.workspaceIds) {
        const entry = entries[id];
        if (entry !== undefined) {
          entry.state = "migrated";
          delete entry.reason;
        }
      }
      return jsonReply({ ok: true, status: status() });
    }
    if (url === "/api/wsl-env/migrations/rollback") {
      const entry = entries[body.workspaceId];
      if (entry !== undefined) entry.state = "rolledBack";
      return jsonReply({ ok: true, status: status() });
    }
    if (url === "/api/wsl-env/migrations") return jsonReply(status());
    if (url.startsWith("/api/wsl-env/status")) return jsonReply({ distros: [], cached: [], running: [] });
    return jsonReply({ status: "current", installed: "0.26.4", running: "0.26.4", checkedAt: 1 });
  };
  const element = harness.slotOf("main").render({});
  const panel = mountComponent(element.type, element.props);
  await panel.settle(40);
  const tree = panel.current();
  const shown = texts(tree).join("\n");
  assert.ok(
    findElement(tree, (entry) => entry.props?.title === "旧版 WSL 工作区升级") !== undefined,
    "the migration card is present",
  );
  assert.match(shown, /已升级：1，跳过：1，失败：1。/u, "the card counts every state");
  assert.ok(shown.includes("project — skipped: expected one directory resource, found 2"), "the skipped reason is shown");
  assert.ok(shown.includes("failed-project — failed: cannot create the placeholder"), "the failed reason is shown");
  assert.ok(shown.includes("migrated-project — migrated"), "the migrated entry is shown");
  assert.ok(shown.includes("高级：工作区与会话运行环境明细"), "the folded environment overview renders in the panel");
  assert.ok(shown.includes("project — WSL · 升级跳过"), "the visible workspace mode and migration state are shown");
  assert.ok(shown.includes("1 × WSL") && shown.includes("1 × 待切换到 WSL"), "every session type is counted");
  assert.equal(harness.modeRequests.filter((request) => request.url.endsWith("/repair")).length, 0, "the overview never triggers a repair");
  assert.ok(buttonOf(tree, "重试跳过项") !== undefined, "skipped and failed entries offer retry");
  assert.ok(buttonOf(tree, "回滚") !== undefined, "migrated entries offer rollback");

  click(panel.current(), "重试跳过项");
  await panel.settle(40);
  const retried = calls.filter((entry) => entry.method === "POST" && entry.url === "/api/wsl-env/migrations/retry");
  assert.deepEqual(retried[0]?.body, { workspaceIds: ["ws-1"] }, "retry names the skipped workspace");
  assert.match(texts(panel.current()).join("\n"), /已升级：2，跳过：0，失败：1。/u);

  click(panel.current(), "重试跳过项");
  await panel.settle(40);
  const retriedAgain = calls.filter((entry) => entry.method === "POST" && entry.url === "/api/wsl-env/migrations/retry");
  assert.deepEqual(retriedAgain[1]?.body, { workspaceIds: ["ws-2"] }, "retry names the failed workspace");
  assert.match(texts(panel.current()).join("\n"), /已升级：3，跳过：0，失败：0。/u);
  assert.equal(buttonOf(panel.current(), "重试跳过项"), undefined, "no retry remains after both entries migrate");

  click(panel.current(), "回滚");
  await panel.settle(40);
  const rolled = calls.filter((entry) => entry.method === "POST" && entry.url === "/api/wsl-env/migrations/rollback");
  assert.deepEqual(rolled[0]?.body, { workspaceId: "ws-1" }, "rollback names the migrated workspace");
  assert.match(texts(panel.current()).join("\n"), /已升级：2，跳过：0，失败：0。/u);
  assert.ok(
    calls.filter((entry) => entry.method === "GET" && entry.url === "/api/wsl-env/migrations").length >= 4,
    "each action reloads the migration status",
  );
  panel.unmount();
});

test("the panel mode overview shows every visible workspace and session type count without repairing", async () => {
  const harness = accessHarness({ locale: "en" });
  harness.setModeSnapshot(modeSnapshot({
    workspaces: [
      modeWorkspace({
        workspaceId: "w-1",
        title: "proj",
        mode: "wsl-b",
        tags: ["multi-directory", "bundle-unavailable"],
        migration: { state: "migrated" },
      }),
      modeWorkspace({ workspaceId: "w-2", title: "win", mode: "windows", tags: [], migration: { state: "not-needed" } }),
      modeWorkspace({ workspaceId: "w-3", title: "mixed", mode: "mixed", tags: ["windows-access"], migration: { state: "pending" } }),
    ],
    sessions: [
      modeSession({ sessionId: "s-1", type: "wsl-b" }),
      modeSession({ sessionId: "s-2", type: "wsl-b" }),
      modeSession({
        sessionId: "s-3",
        type: "legacy-wsl-a",
        repair: { needed: true, target: "wsl-a", targetAvailable: true, state: "pending" },
      }),
      modeSession({ sessionId: "s-4", type: "windows" }),
    ],
  }));
  harness.sandbox.fetch = async (/** @type {string} */ input) => {
    const url = String(input);
    if (url.startsWith("/api/wsl-env/status")) return jsonReply({ distros: [], cached: [], running: [] });
    if (url === "/api/wsl-env/migrations") {
      return jsonReply({ ok: true, defaultMode: "b", autoMigrate: true, officialBundleAvailable: true, journal: null });
    }
    return jsonReply({ status: "current", installed: "0.41.0", running: "0.41.0", checkedAt: 1 });
  };
  const main = harness.slotOf("main").render({});
  const dock = harness.slotOf("conversation.input.dock").render({});
  assert.equal(main.props.modeStore, dock.props.modeStore, "the panel shares the client's mode store");
  const panel = mountComponent(main.type, main.props);
  await panel.settle(40);
  const shown = texts(panel.current()).join("\n");
  assert.match(shown, /Advanced: workspace and session environments/u, "the folded environment overview renders in the panel");
  assert.ok(
    shown.includes("proj — WSL · Upgraded · Multiple folders · Execution Host bundle unavailable"),
    "each visible workspace shows its mode, migration state and tags",
  );
  assert.ok(
    shown.includes("win — Windows"),
    "a workspace without tags or notable migration shows no trailing separator",
  );
  assert.ok(shown.includes("mixed — Mixed folders · Upgrade pending · Windows access"), "every visible workspace is listed");
  assert.ok(shown.includes("2 × WSL"), "sessions are counted per type");
  assert.ok(shown.includes("1 × Switching to WSL (legacy)"), "a legacy type is counted under its Host classification");
  assert.ok(shown.includes("1 × Windows"), "every session type is counted");
  assert.equal(
    harness.modeRequests.filter((request) => request.url.endsWith("/repair")).length,
    0,
    "the panel overview never repairs a session",
  );
  assert.ok(
    harness.modeRequests.some((request) => request.url === "/api/wsl-env/session-modes" && request.method === "GET"),
    "the overview reads the shared store snapshot",
  );
  panel.unmount();
});

test("the panel mode overview reports loading and unavailable modes and retries without repairing", async () => {
  const harness = accessHarness({ locale: "en" });
  harness.setModeSnapshot("error");
  harness.sandbox.fetch = async (/** @type {string} */ input) => {
    const url = String(input);
    if (url.startsWith("/api/wsl-env/status")) return jsonReply({ distros: [], cached: [], running: [] });
    if (url === "/api/wsl-env/migrations") {
      return jsonReply({ ok: true, defaultMode: "b", autoMigrate: true, officialBundleAvailable: true, journal: null });
    }
    return jsonReply({ status: "current", installed: "0.41.0", running: "0.41.0", checkedAt: 1 });
  };
  const element = harness.slotOf("main").render({});
  const panel = mountComponent(element.type, element.props);
  assert.match(texts(panel.current()).join("\n"), /Loading environments…/u, "the first render awaits the snapshot");
  await panel.settle(40);
  assert.match(texts(panel.current()).join("\n"), /Environments unavailable/u, "the failed mode read is reported");
  assert.equal(
    harness.modeRequests.filter((request) => request.url.endsWith("/repair")).length,
    0,
    "a failed mode read never repairs",
  );
  assert.ok(buttonOf(panel.current(), "Retry") !== undefined, "a failed mode read offers retry");
  harness.setModeSnapshot(modeSnapshot({
    workspaces: [modeWorkspace({ workspaceId: "w-1", title: "proj" })],
    sessions: [modeSession({
      sessionId: "s-1",
      type: "wsl-b",
      repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" },
    })],
  }));
  const loadsBefore = harness.modeRequests.filter((request) => request.url === "/api/wsl-env/session-modes").length;
  click(panel.current(), "Retry");
  await panel.settle(40);
  const loadsAfter = harness.modeRequests.filter((request) => request.url === "/api/wsl-env/session-modes").length;
  assert.ok(loadsAfter > loadsBefore, "retry reloads the snapshot");
  assert.match(
    texts(panel.current()).join("\n"),
    /proj — WSL/u,
    "the retried snapshot is shown",
  );
  assert.equal(
    harness.modeRequests.filter((request) => request.url.endsWith("/repair")).length,
    0,
    "retrying the read never triggers a session repair",
  );
  panel.unmount();
});

test("a failed migration action reports the error and re-enables its buttons", async () => {
  const harness = accessHarness({});
  const journal = {
    version: 1,
    migrationVersion: 1,
    startedAt: "2026-12-24T00:00:00.000Z",
    entries: {
      "ws-1": {
        workspaceId: "ws-1",
        environmentId: "env-1",
        title: "project",
        before: [{ kind: "dir", path: WSL }],
        state: "skipped",
        reason: "expected one directory resource, found 2",
        updatedAt: "2026-12-24T00:00:00.000Z",
      },
      "ws-2": {
        workspaceId: "ws-2",
        environmentId: "env-2",
        title: "project",
        before: [{ kind: "dir", path: WSL }],
        state: "migrated",
        updatedAt: "2026-12-24T00:00:00.000Z",
      },
    },
  };
  /** @type {(response: Response) => void} */
  let release = () => {};
  const pending = /** @type {Promise<Response>} */ (new Promise((resolve) => { release = resolve; }));
  let pendingUsed = false;
  /** @type {Array<{ url: string, method: string }>} */
  const calls = [];
  harness.sandbox.fetch = async (/** @type {string} */ input, /** @type {{ method?: string }} */ init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push({ url, method });
    if (url === "/api/wsl-env/migrations/retry") {
      if (!pendingUsed) {
        pendingUsed = true;
        return pending;
      }
      return jsonReply({ ok: false, error: "the migration endpoint refused the retry" });
    }
    if (url === "/api/wsl-env/migrations") {
      return jsonReply({ ok: true, defaultMode: "b", autoMigrate: true, officialBundleAvailable: true, journal });
    }
    if (url.startsWith("/api/wsl-env/status")) return jsonReply({ distros: [], cached: [], running: [] });
    return jsonReply({ status: "current", installed: "0.26.4", running: "0.26.4", checkedAt: 1 });
  };
  const element = harness.slotOf("main").render({});
  const panel = mountComponent(element.type, element.props);
  await panel.settle(40);
  assert.ok(buttonOf(panel.current(), "重试跳过项") !== undefined, "the retry action is available");
  click(panel.current(), "重试跳过项");
  await panel.settle(4);
  assert.equal(buttonOf(panel.current(), "重试跳过项")?.props?.disabled, true, "retry is disabled while the request is in flight");
  assert.equal(buttonOf(panel.current(), "回滚")?.props?.disabled, true, "rollback is disabled while the request is in flight");
  release(jsonReply({ ok: false, code: "WORKSPACE_MIGRATION_BUSY", error: "a migration is already running" }, 503));
  await panel.settle(40);
  assert.match(texts(panel.current()).join("\n"), /a migration is already running/u, "the route's explicit error is reported");
  assert.equal(buttonOf(panel.current(), "重试跳过项")?.props?.disabled, false, "retry is usable again");
  assert.equal(buttonOf(panel.current(), "回滚")?.props?.disabled, false, "rollback is usable again");

  click(panel.current(), "重试跳过项");
  await panel.settle(40);
  assert.match(texts(panel.current()).join("\n"), /the migration endpoint refused the retry/u, "an ok=false answer reports its error");
  assert.equal(
    calls.filter((entry) => entry.method === "POST" && entry.url === "/api/wsl-env/migrations/retry").length,
    2,
    "the second click reached the route",
  );
  panel.unmount();
});

test("the migration card reports an unavailable status without failing the panel", async () => {
  const harness = accessHarness({ locale: "en" });
  harness.setModeSnapshot(modeSnapshot({
    workspaces: [modeWorkspace({ workspaceId: "w-1", title: "proj", migration: { state: "failed" } })],
    sessions: [modeSession({ sessionId: "s-1", type: "wsl-b" })],
  }));
  harness.sandbox.fetch = async (/** @type {string} */ input) => {
    const url = String(input);
    if (url === "/api/wsl-env/migrations") {
      return jsonReply({ ok: false, officialBundleAvailable: false, error: "workspace migration is unavailable" }, 404);
    }
    if (url.startsWith("/api/wsl-env/status")) return jsonReply({ distros: [], cached: [], running: [] });
    return jsonReply({ status: "current", installed: "0.33.0", running: "0.33.0", checkedAt: 1 });
  };
  const element = harness.slotOf("main").render({});
  const panel = mountComponent(element.type, element.props);
  await panel.settle(40);
  const tree = panel.current();
  assert.ok(
    findElement(tree, (entry) => entry.props?.title === "Legacy WSL workspace upgrade") !== undefined,
    "the migration card still renders",
  );
  assert.match(texts(tree).join("\n"), /workspace migration is unavailable/u, "the route's explicit error is shown");
  assert.ok(
    texts(tree).join("\n").includes("proj — WSL · Upgrade failed"),
    "the mode overview still renders when the migration route fails",
  );
  assert.equal(buttonOf(tree, "Retry skipped"), undefined, "no migration action is offered when status is unavailable");
  panel.unmount();
});

test("the migration card guides to the official bundle and still offers rollback", async () => {
  const harness = accessHarness({ locale: "en" });
  /** @type {Record<string, any>} */
  const entries = {
    "ws-1": {
      workspaceId: "ws-1",
      environmentId: "env-1",
      title: "migrated-project",
      before: [{ kind: "dir", path: WSL }],
      state: "migrated",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
    "ws-2": {
      workspaceId: "ws-2",
      environmentId: "env-2",
      title: "rolled-back-project",
      before: [{ kind: "dir", path: WSL }],
      state: "rolledBack",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
  };
  const status = () => ({
    ok: true,
    defaultMode: "b",
    autoMigrate: true,
    officialBundleAvailable: false,
    journal: { version: 1, migrationVersion: 1, startedAt: "2026-12-24T00:00:00.000Z", entries },
  });
  /** @type {Array<{ url: string, method: string, body: unknown }>} */
  const calls = [];
  harness.sandbox.fetch = async (/** @type {string} */ input, /** @type {{ method?: string, body?: string }} */ init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url === "/api/wsl-env/migrations/rollback") {
      entries[body.workspaceId].state = "rolledBack";
      return jsonReply({ ok: true, status: status() });
    }
    if (url === "/api/wsl-env/migrations") return jsonReply(status());
    if (url.startsWith("/api/wsl-env/status")) return jsonReply({ distros: [], cached: [], running: [] });
    return jsonReply({ status: "current", installed: "0.33.0", running: "0.33.0", checkedAt: 1 });
  };
  const element = harness.slotOf("main").render({});
  const panel = mountComponent(element.type, element.props);
  await panel.settle(40);
  const tree = panel.current();
  const shown = texts(tree).join("\n");
  assert.match(shown, /Upgrading legacy WSL workspaces needs the official Execution Host bundle/u, "the bundle guidance is shown");
  assert.equal(buttonOf(tree, "Rollback")?.props?.disabled, false, "rollback stays available without the bundle");
  assert.equal(buttonOf(tree, "Upgrade again")?.props?.disabled, true, "upgrading again waits for the bundle");
  click(panel.current(), "Rollback");
  await panel.settle(40);
  assert.deepEqual(
    calls.filter((entry) => entry.method === "POST").map((entry) => [entry.url, entry.body]),
    [["/api/wsl-env/migrations/rollback", { workspaceId: "ws-1" }]],
  );
  panel.unmount();
});

test("the migration card offers migrate again for rolledBack entries and shows pending entries", async () => {
  const harness = accessHarness({});
  /** @type {Record<string, any>} */
  const entries = {
    "ws-1": {
      workspaceId: "ws-1",
      environmentId: "env-1",
      title: "project",
      before: [{ kind: "dir", path: WSL }],
      state: "rolledBack",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
    "ws-2": {
      workspaceId: "ws-2",
      environmentId: "env-2",
      title: "interrupted",
      before: [{ kind: "dir", path: WSL }],
      state: "pending",
      reason: "could not verify the pending migration",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
  };
  const status = () => ({
    ok: true,
    defaultMode: "b",
    autoMigrate: true,
    officialBundleAvailable: true,
    journal: { version: 1, migrationVersion: 1, startedAt: "2026-12-24T00:00:00.000Z", entries },
  });
  /** @type {Array<{ url: string, method: string, body: unknown }>} */
  const calls = [];
  harness.sandbox.fetch = async (/** @type {string} */ input, /** @type {{ method?: string, body?: string }} */ init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url === "/api/wsl-env/migrations/retry") {
      entries[body.workspaceIds[0]].state = "migrated";
      delete entries[body.workspaceIds[0]].reason;
      return jsonReply({ ok: true, status: status() });
    }
    if (url === "/api/wsl-env/migrations") return jsonReply(status());
    if (url.startsWith("/api/wsl-env/status")) return jsonReply({ distros: [], cached: [], running: [] });
    return jsonReply({ status: "current", installed: "0.33.0", running: "0.33.0", checkedAt: 1 });
  };
  const element = harness.slotOf("main").render({});
  const panel = mountComponent(element.type, element.props);
  await panel.settle(40);
  const tree = panel.current();
  const shown = texts(tree).join("\n");
  assert.ok(shown.includes("待处理：1"), "pending entries are counted");
  assert.ok(shown.includes("interrupted — pending: could not verify the pending migration"), "the pending reason is shown");
  assert.ok(buttonOf(tree, "再次升级") !== undefined, "rolledBack entries offer upgrade again");
  click(panel.current(), "再次升级");
  await panel.settle(40);
  assert.deepEqual(
    calls.filter((entry) => entry.method === "POST").map((entry) => [entry.url, entry.body]),
    [["/api/wsl-env/migrations/retry", { workspaceIds: ["ws-1"] }]],
  );
  assert.match(texts(panel.current()).join("\n"), /已升级：1，跳过：0，失败：0。/u);
  panel.unmount();
});

test("the reminder fails visible when the settings read throws", async () => {
  const harness = accessHarness({ summary: { cwd: WSL, blank: true }, settings: "throws" });
  const banner = harness.banner();
  await banner.settle();
  assert.notEqual(banner.current(), null, "a throwing settings read warns instead of disappearing");
  assert.ok(buttonOf(banner.current(), "切换为 WSL 模式") !== undefined, "the fallback target is actionable");
  banner.unmount();
});

test("a switch that cannot record the fix keeps the warning and says what failed", async () => {
  const harness = accessHarness({ summary: { cwd: WSL, blank: true }, paths: [WSL] });
  harness.failWrite("配置只读");
  const banner = harness.banner();
  await banner.settle();
  click(banner.current(), "切换为 WSL 模式");
  await banner.settle();
  assert.deepEqual(harness.selects, [["s1", "wsl"]], "the switch itself still ran");
  assert.equal(harness.updates.length, 1, "the record write was attempted");
  const shown = texts(banner.current()).join("\n");
  assert.match(shown, /已切换，但写入访问方式失败/);
  assert.match(shown, /配置只读/, "the settings failure is named");
  banner.unmount();
});

test("a switch without the preset service reports the unavailable session service", async () => {
  const harness = accessHarness({ summary: { cwd: WSL, blank: true }, presets: false });
  const banner = harness.banner();
  await banner.settle();
  click(banner.current(), "切换为 WSL 模式");
  await banner.settle();
  const shown = texts(banner.current()).join("\n");
  assert.match(shown, /切换失败/);
  assert.match(shown, /会话服务不可用/);
  assert.equal(harness.updates.length, 0);
  banner.unmount();
});

test("a failed record correction leaves the action available and names the failure", async () => {
  const harness = accessHarness({ summary: { cwd: WSL, blank: false }, paths: [WSL] });
  harness.failWrite("写入被拒绝");
  const banner = harness.banner();
  await banner.settle();
  click(banner.current(), "以后用 WSL 打开");
  await banner.settle();
  const shown = texts(banner.current()).join("\n");
  assert.match(shown, /写入失败/);
  assert.match(shown, /写入被拒绝/);
  assert.ok(buttonOf(banner.current(), "以后用 WSL 打开") !== undefined, "the operator can retry");
  banner.unmount();
});

test("the recorded-directory comparison is case-insensitive and ignores a trailing separator", async () => {
  const harness = accessHarness({
    summary: { cwd: "\\\\WSL.LOCALHOST\\UBUNTU\\home\\you\\proj", blank: false },
    paths: ["\\\\wsl.localhost\\ubuntu\\home\\you\\proj\\"],
  });
  const banner = harness.banner();
  await banner.settle();
  assert.match(
    texts(banner.current()).join("\n"),
    /该目录记录为“Windows 访问”/,
    "UNC comparison matches the server's case-insensitive rule",
  );
  banner.unmount();
});

test("the menu item tolerates a session snapshot that is not ready", () => {
  for (const sessionList of [null, {}, { byId: undefined }]) {
    const { module: client } = loadClient();
    const harness = makeCtx({ sessionList });
    client.apply(harness.ctx);
    const menu = harness.menus[0];
    assert.ok(menu !== undefined);
    assert.equal(menu.resolve({ sessionId: "s1" }).length, 0, "a missing snapshot offers nothing");
  }
});

/**
 * One blocked verdict with a failing and a warning check, complete enough for
 * the panel's summary, findings, and expandable details.
 * @param {string} distro - the distro the verdict answers for.
 * @returns {Record<string, unknown>} the stored view.
 */
const blockedView = (distro) => ({
  distro,
  verdict: "blocked",
  full: false,
  repaired: false,
  repairs: [],
  repairable: [],
  checkedAt: Date.now(),
  cached: true,
  source: "user",
  counts: { ok: 0, warn: 1, fail: 1, info: 0, skipped: 0, unknown: 0 },
  sections: [
    { section: "sandbox", ok: 0, warn: 0, fail: 1, info: 0, skipped: 0, unknown: 0 },
    { section: "session", ok: 0, warn: 1, fail: 0, info: 0, skipped: 0, unknown: 0 },
  ],
  failures: [{ id: "sandbox.bwrap", detail: "bwrap missing", remedy: "install bubblewrap" }],
  warnings: [{ id: "session.linger", detail: "linger off", remedy: "enable linger" }],
  checks: [
    { id: "sandbox.bwrap", title: "bubblewrap", status: "fail", detail: "bwrap missing", remedy: "install bubblewrap", section: "sandbox" },
    { id: "session.linger", title: "Linger", status: "warn", detail: "linger off", section: "session" },
  ],
  notRun: 3,
  blockers: ["sandbox.bwrap"],
});

/**
 * Mount the panel against a fetch that serves one blocked distro.
 * @param {ReturnType<typeof accessHarness>} harness - the loaded client harness.
 * @returns {Promise<ReturnType<typeof mountComponent>>} the settled panel.
 */
const mountBlockedPanel = async (harness) => {
  harness.sandbox.fetch = async (/** @type {string} */ input) => {
    const url = String(input);
    if (url.startsWith("/api/wsl-env/status")) {
      return new Response(JSON.stringify({ distros: ["Ubuntu"], cached: [blockedView("Ubuntu")], running: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ status: "current", installed: "0.26.4", running: "0.26.4", checkedAt: 1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const element = harness.slotOf("main").render({});
  const panel = mountComponent(element.type, element.props);
  await panel.settle(40);
  return panel;
};

test("the panel renders English when the harness locale is English", async () => {
  const harness = accessHarness({ locale: "en" });
  const panel = await mountBlockedPanel(harness);
  const tree = panel.current();
  assert.ok(buttonOf(tree, "Quick check") !== undefined, "the quick action is English");
  assert.ok(buttonOf(tree, "Full diagnosis") !== undefined, "the full action is English");
  assert.ok(buttonOf(tree, "Clear") !== undefined, "the clear action is English");
  // The findings headings ride the IssueList props (the plain-function render
  // records sub-components without calling them).
  /** @type {string[]} */
  const headings = [];
  /** @param {any} node - element, array of children, or nothing. */
  const walk = (node) => {
    if (node === null || node === undefined || typeof node === "string") return;
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    if (typeof node.props?.heading === "string") headings.push(node.props.heading);
    walk(node.props?.children);
  };
  walk(tree);
  assert.ok(headings.includes("To fix (1)"), "the findings heading is English");
  assert.ok(headings.includes("Warnings (1)"), "the warnings heading is English");
  assert.ok(!texts(tree).join("\n").includes("快速检查"), "no Chinese chrome leaks into the English panel");
  // Mount the pill and the details for real (with the panel's own translate
  // function) to assert the understandability rendering: a localized verdict,
  // section name, check title and description instead of a bare id.
  const pillEl = findElement(tree, (entry) => entry.type?.name === "CheckPill");
  assert.ok(pillEl !== undefined, "the row renders a pill");
  const pill = mountComponent(pillEl.type, pillEl.props);
  assert.match(String(pill.current()?.props?.label), /Blocked · 1/u, "the verdict pill is English");
  pill.unmount();
  const detailsEl = findElement(tree, (entry) => entry.type?.name === "CheckDetails");
  assert.ok(detailsEl !== undefined, "the row renders the details toggle");
  const details = mountComponent(detailsEl.type, detailsEl.props);
  const toggle = findElement(details.current(), (entry) => entry.type === "button" && texts(entry).join("").includes("Show check details"));
  assert.ok(toggle !== undefined, "the details toggle is English");
  toggle.props.onClick();
  await details.settle(40);
  const open = texts(details.current()).join("\n");
  assert.match(open, /Sandbox \(1\)/u, "the section name is localized");
  assert.match(open, /Result \/ remedy/u, "the details render an aligned table with column headers");
  assert.match(open, /fix: install bubblewrap/u, "the remedy keeps its localized frame");
  // The one-line description rides the check name's tooltip instead of its own
  // line, so the table stays one row per check.
  const titled = findElement(details.current(), (entry) => entry.props?.title === "Whether the bwrap sandbox binary is installed in the distro.");
  assert.ok(titled !== undefined, "the check description is the name's hover tooltip");
  assert.ok(!open.includes("check."), "no raw catalog key leaks into the details");
  assert.ok(!open.includes(".desc"), "no raw description key leaks into the details");
  details.unmount();
  panel.unmount();
});

test("the panel re-renders when the harness language switches", async () => {
  const harness = accessHarness({ locale: "zh" });
  const panel = await mountBlockedPanel(harness);
  assert.ok(buttonOf(panel.current(), "快速检查") !== undefined, "the panel starts Chinese");
  harness.switchLocale("en");
  await panel.settle(40);
  assert.ok(buttonOf(panel.current(), "Quick check") !== undefined, "the subscription re-rendered the panel in English");
  assert.equal(buttonOf(panel.current(), "快速检查"), undefined, "the Chinese label is gone after the switch");
  panel.unmount();
});

test("the client catalogs keep English and Chinese keys in parity", () => {
  const enKeys = Object.keys(en).sort();
  const zhKeys = Object.keys(zh).sort();
  assert.ok(enKeys.length > 0, "the English catalog is non-empty");
  assert.deepEqual(zhKeys, enKeys, "every English key has a Chinese counterpart and vice versa");
});

test("the onboarding guide points at the default WSL workspace flow without internal jargon", () => {
  const enStep3 = en["onboarding.step3"];
  const zhStep3 = zh["onboarding.step3"];
  assert.ok(enStep3 !== undefined, "the English guide has a third step");
  assert.ok(zhStep3 !== undefined, "the Chinese guide has a third step");
  assert.match(enStep3, /Add workspace/u, "the English guide points to Add workspace");
  assert.match(zhStep3, /添加工作区/u, "the Chinese guide points to 添加工作区");
  assert.match(enStep3, /WSL/u, "the English guide names WSL");
  assert.match(zhStep3, /WSL/u, "the Chinese guide names WSL");
  assert.doesNotMatch(enStep3, /Layer [AB]/u, "the English guide drops Layer A/B jargon");
  assert.doesNotMatch(zhStep3, /Layer [AB]/u, "the Chinese guide drops Layer A/B jargon");
  assert.doesNotMatch(enStep3, /Remote WSL/u, "the English guide no longer sends users to the fallback wizard");
  assert.doesNotMatch(zhStep3, /Remote WSL/u, "the Chinese guide no longer sends users to the fallback wizard");
});

test("the onboarding guide only ever copies the narrow bubblewrap install, never the full repair", () => {
  // `--install-only` implies the fix and install flags and refuses to combine
  // with --fix-owned, so it installs bubblewrap and nothing else; the older
  // --fix --install pair also enabled linger, edited the Host's gitconfig and
  // installed four more packages (#173 item 1).
  const narrow = "npx dsh-wsl-doctor --install-only --yes";
  for (const [locale, step2] of [["en", en["onboarding.step2"]], ["zh", zh["onboarding.step2"]]]) {
    assert.ok(step2 !== undefined, `${locale}: the guide has a second step`);
    assert.ok(step2.includes(narrow), `${locale}: the second step names the narrow install`);
    assert.doesNotMatch(step2, /--fix --install/u, `${locale}: the second step no longer names the full repair`);
  }
  const panel = readFileSync(new URL("../client/panel.js", import.meta.url), "utf8");
  const copied = [...panel.matchAll(/CopyBtn, \{ text: "(npx dsh-wsl-doctor[^"]*)"/gu)].map((match) => match[1]);
  assert.ok(copied.length > 0, "the onboarding box has a copy button for the doctor command");
  assert.deepEqual([...new Set(copied)], [narrow], "every copy button next to the second step copies the narrow install");
});

test("the exec-host refusal points at Add workspace instead of the hidden fallback page", () => {
  const enDenied = en["preset.execHostUncDenied"];
  const zhDenied = zh["preset.execHostUncDenied"];
  assert.ok(enDenied !== undefined, "the English refusal exists");
  assert.ok(zhDenied !== undefined, "the Chinese refusal exists");
  assert.match(enDenied, /Add workspace/u, "the English refusal names the current Add workspace path");
  assert.match(enDenied, /Standard mode \(WSL legacy\)/u, "the English refusal keeps the legacy alternative");
  assert.match(zhDenied, /添加工作区/u, "the Chinese refusal names the current Add workspace path");
  assert.match(zhDenied, /标准模式（WSL 旧版）/u, "the Chinese refusal keeps the legacy alternative");
  assert.doesNotMatch(enDenied, /Layer [AB]/u, "the English refusal drops Layer A/B jargon");
  assert.doesNotMatch(zhDenied, /Layer [AB]/u, "the Chinese refusal drops Layer A/B jargon");
  assert.doesNotMatch(enDenied, /Remote WSL/u, "the English refusal no longer points at the hidden fallback page");
  assert.doesNotMatch(zhDenied, /远程 WSL/u, "the Chinese refusal no longer points at the hidden fallback page");
  assert.doesNotMatch(enDenied, /experimental/iu, "the English refusal no longer calls the flow experimental");
  assert.doesNotMatch(zhDenied, /实验/u, "the Chinese refusal no longer calls the flow experimental");
});

test("extractCopyableCommand extracts self-contained CLI remedies without prose suffixes", () => {
  assert.equal(
    extractCopyableCommand('wsl.exe -d ubuntu -u root -- sh -c "apt-get update -qq && apt-get install -y bubblewrap", run "pnpm run bootstrap ubuntu --install", or run "npx dsh-wsl-doctor --fix --install --yes"'),
    'wsl.exe -d ubuntu -u root -- sh -c "apt-get update -qq && apt-get install -y bubblewrap"',
  );
  assert.equal(
    extractCopyableCommand('wsl.exe -d ubuntu -- loginctl enable-linger "$(id -un)" (this needs the user\'s own session; run it inside the distro)'),
    'wsl.exe -d ubuntu -- loginctl enable-linger "$(id -un)"',
  );
  assert.equal(
    extractCopyableCommand('on Windows: git config --global --add safe.directory "//wsl.localhost/*", then restart the app'),
    'git config --global --add safe.directory "//wsl.localhost/*"',
  );
  assert.equal(extractCopyableCommand("reinstall the plugin from Packages"), "");
});

test("panel shows empty-state install guide and hidden internal helper distro note", async () => {
  const harness = accessHarness({ locale: "en" });
  harness.sandbox.fetch = async (/** @type {string} */ input) => {
    const url = String(input);
    if (url.startsWith("/api/wsl-env/status")) {
      return new Response(JSON.stringify({
        distros: [],
        internalDistros: ["docker-desktop", "docker-desktop-data"],
        running: [],
        cached: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ status: "current", installed: "0.33.0", running: "0.33.0", checkedAt: 1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const element = harness.slotOf("main").render({});
  const panel = mountComponent(element.type, element.props);
  await panel.settle(40);
  const shown = texts(panel.current()).join("\n");
  assert.match(shown, /First-time setup guide \(3 steps\)/u);
  assert.match(shown, /No distros found\./u);
  assert.match(shown, /wsl --install/u);
  assert.match(shown, /docker-desktop, docker-desktop-data/u);
  panel.unmount();
});

test("panel gates 1-click bubblewrap install and system fixes behind inline confirmation", async () => {
  /** @type {Array<{ method: string, url: string }>} */
  const calls = [];
  const view = {
    ...blockedView("Ubuntu"),
    installable: true,
    systemRepairable: ["session.linger", "git.win-safe"],
    failures: [{
      id: "sandbox.bwrap",
      detail: "missing",
      remedy: 'wsl.exe -d Ubuntu -u root -- sh -c "apt-get update -qq && apt-get install -y bubblewrap"',
    }],
  };
  const harness = accessHarness({ locale: "en" });
  harness.sandbox.fetch = async (/** @type {string} */ input, /** @type {RequestInit} */ init = {}) => {
    const url = String(input);
    const method = String(init.method ?? "GET");
    calls.push({ method, url });
    if (url.startsWith("/api/wsl-env/status")) {
      if (method === "GET") {
        return new Response(JSON.stringify({ distros: ["Ubuntu"], cached: [view], running: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        ...view,
        verdict: "ready",
        repaired: true,
        installable: false,
        systemRepairable: [],
        repairs: [{ id: "fix.install", title: "Package installation", status: "ok", detail: "completed" }],
        failures: [],
        warnings: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ status: "current", installed: "0.33.0", running: "0.33.0", checkedAt: 1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const element = harness.slotOf("main").render({});
  const panel = mountComponent(element.type, element.props);
  await panel.settle(40);
  // Render IssueList while the failure is active to confirm CopyBtn renders on copyable remedies.
  const issueEl = findElement(panel.current(), (entry) => entry.type?.name === "IssueList" && Array.isArray(entry.props?.items) && entry.props.items.length > 0);
  assert.ok(issueEl !== undefined);
  const issueMounted = mountComponent(issueEl.type, issueEl.props);
  assert.ok(findElement(issueMounted.current(), (entry) => entry.type?.name === "CopyBtn") !== undefined);
  issueMounted.unmount();

  click(panel.current(), "Fix system setup (2)");
  await panel.settle(40);
  assert.ok(!calls.some((c) => c.method === "POST"), "system fix also requires confirmation");
  assert.ok(buttonOf(panel.current(), "Confirm apply") !== undefined);
  click(panel.current(), "Cancel");
  await panel.settle(40);

  click(panel.current(), "Install bubblewrap");
  await panel.settle(40);
  assert.ok(!calls.some((c) => c.method === "POST"), "first click opens confirmation instead of installing immediately");
  assert.ok(buttonOf(panel.current(), "Confirm install (root)") !== undefined);
  click(panel.current(), "Confirm install (root)");
  await panel.settle(40);
  assert.ok(calls.some((c) => c.method === "POST" && c.url.includes("action=install")), "confirming triggers POST ?action=install");
  panel.unmount();
});

test("directory-flow wiring registers directory.browser and occupies all four slots at priority 100", () => {
  const { module: client } = loadClient();
  const harness = makeCtx({ registerFactory: true });
  client.apply(harness.ctx);

  assert.equal(harness.factories.length, 1);
  assert.equal(harness.factories[0]?.options?.name, "directory.browser");
  assert.equal(harness.factories[0]?.options?.scope, "root");

  const flowSpecs = harness.registrations
    .map((entry) => entry.spec)
    .filter((spec) => String(spec.name).endsWith(".directoryFlow"));
  assert.deepEqual(
    flowSpecs.map((spec) => [spec.name, spec.priority]),
    [
      ["conversation.hero.workspace.directoryFlow", 100],
      ["sidebar.workspaces.directoryFlow", 100],
      ["workspace.picker.directoryFlow", 100],
      ["workspace.dialogs.directoryFlow", 100],
    ],
  );

  /** @type {Array<{ name: string, props: any, options: any }>} */
  const calls = [];
  const onPicked = () => {};
  const onCancel = () => {};
  const onError = () => {};
  const renderFactorySlot = (/** @type {string} */ name, /** @type {any} */ props, /** @type {any} */ options) => {
    calls.push({ name, props, options });
    return { rendered: name };
  };

  const outlet = harness.registrations.find((entry) => entry.spec.name === "sidebar.workspaces.directoryFlow");
  assert.ok(outlet !== undefined);
  const outletResult = outlet.render({
    open: true,
    busy: false,
    onPicked,
    onCancel,
    onError,
    extra: "ignored",
    renderFactorySlot,
  });
  assert.equal(outletResult?.rendered, "directory.browser");

  const factoryResult = harness.factories[0]?.component({
    open: true,
    busy: false,
    onPicked,
    onCancel,
    onError,
    extra: "ignored",
    renderFactorySlot,
  });
  assert.equal(factoryResult?.rendered, "directory.browser.web");

  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.name, "directory.browser");
  assert.equal(calls[1]?.name, "directory.browser.web");
  for (const call of calls) {
    assert.deepEqual(Object.keys(call.props).sort(), ["busy", "onCancel", "onError", "onPicked", "open"]);
    assert.equal(call.props.open, true);
    assert.equal(call.props.busy, false);
    assert.equal(call.props.onPicked, onPicked);
    assert.equal(call.props.onCancel, onCancel);
    assert.equal(call.props.onError, onError);
    assert.equal(call.options?.fallback, null);
  }
});

test("directory-flow wiring tolerates an existing directory.browser factory and rethrows unexpected errors", () => {
  const { module: client } = loadClient();
  const existing = makeCtx({ registerFactory: true, existingDirectoryBrowserFactory: true });
  client.apply(existing.ctx);
  assert.equal(existing.factories.length, 0);
  const flowSpecs = existing.registrations
    .map((entry) => entry.spec)
    .filter((spec) => String(spec.name).endsWith(".directoryFlow"));
  assert.equal(flowSpecs.length, 4);
  assert.ok(flowSpecs.every((spec) => spec.priority === 100));

  const broken = makeCtx({
    registerFactory: () => {
      throw new Error("unexpected slots failure");
    },
  });
  assert.throws(() => client.apply(broken.ctx), /unexpected slots failure/);
});

test("panel surfaces an explicit alert when directory-picker frontend wiring is incomplete", async () => {
  /** @param {{ registerFactory?: boolean, slotSnapshot?: (root?: string) => unknown[] }} [options] */
  const renderPanelAlerts = async (options = {}) => {
    const harness = accessHarness({ locale: "en", ...options });
    harness.sandbox.fetch = async (/** @type {string} */ input) => {
      const url = String(input);
      if (url.startsWith("/api/wsl-env/status")) {
        return new Response(JSON.stringify({ distros: ["Ubuntu"], cached: [], running: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ status: "current", installed: "0.33.0", running: "0.33.0", checkedAt: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const element = harness.slotOf("main").render({});
    const panel = mountComponent(element.type, element.props);
    await panel.settle(40);
    const alert = findElement(panel.current(), (entry) => entry.props?.role === "alert"
      && texts(entry).some((text) => text.includes("Workspace directory picker surface is incomplete")));
    const found = alert === undefined ? null : texts(alert).join(" ");
    panel.unmount();
    return found;
  };

  assert.equal(await renderPanelAlerts(), null, "without snapshot(), the panel stays quiet");

  assert.equal(
    await renderPanelAlerts({
      registerFactory: true,
      slotSnapshot: (root) => {
        if (root === "sidebar.workspaces.directoryFlow") return [{ name: root, occupants: [{ active: true }] }];
        if (root === "factory:directory.browser") return [{ name: "directory.browser" }];
        if (root === "factory:directory.browser.web") return [{ name: "directory.browser.web" }];
        return [];
      },
    }),
    null,
    "healthy slot + factory shows no alert",
  );

  const missingSlotAlert = await renderPanelAlerts({
    registerFactory: true,
    slotSnapshot: (root) => {
      if (root === "sidebar.workspaces.directoryFlow") return [{ name: root, occupants: [] }];
      if (root === "factory:directory.browser") return [{ name: "directory.browser" }];
      if (root === "factory:directory.browser.web") return [{ name: "directory.browser.web" }];
      return [];
    },
  });
  assert.ok(missingSlotAlert !== null);
  assert.match(missingSlotAlert, /sidebar\.workspaces\.directoryFlow/);

  const missingFactoryAlert = await renderPanelAlerts({
    registerFactory: true,
    slotSnapshot: (root) => {
      if (root === "sidebar.workspaces.directoryFlow") return [{ name: root, occupants: [{ active: true }] }];
      if (root === "factory:directory.browser") return [{ name: "directory.browser" }];
      return [];
    },
  });
  assert.ok(missingFactoryAlert !== null);
  assert.match(missingFactoryAlert, /factory:directory\.browser\.web/);

  assert.equal(
    await renderPanelAlerts({
      registerFactory: true,
      slotSnapshot: (root) => {
        if (root === "sidebar.workspaces.directoryFlow") {
          return [{ name: root, occupants: [{ priority: 0, active: true }, { priority: 100, active: false }] }];
        }
        if (root === "factory:directory.browser") return [{ name: "directory.browser" }];
        return [];
      },
    }),
    null,
    "0.2.3-alpha.3 priority-0 direct occupant suppresses false-positive factory:directory.browser.web alert",
  );
});


test("wizard journey matrix picks the workspace belonging to the selected distro", async () => {
  const NATIVE = "/home/andy/tests/sth";
  const PLACEHOLDERS = {
    "wsl-FedoraLinux-44": "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\55739139df794530\\sth",
    "wsl-openSUSE-Tumbleweed": "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\753228fccd3dd614\\sth",
  };
  const HOST_BY_PLACEHOLDER = new Map(Object.entries(PLACEHOLDERS).map(([host, path]) => [path.toLowerCase(), host]));
  const hostOfPlaceholder = (/** @type {unknown} */ path) => typeof path === "string" ? HOST_BY_PLACEHOLDER.get(path.toLowerCase()) : undefined;
  const markerHostOfItem = (/** @type {any} */ item) => {
    if (typeof item?.remoteHost === "string") return item.remoteHost;
    return hostOfPlaceholder(item?.localPath) ?? hostOfPlaceholder(item?.path);
  };
  const scenarios = [
    {
      name: "creates a new workspace instead of reusing another distro's same-path workspace",
      existing: [{ workspaceId: "ws-fedora", path: NATIVE, localPath: PLACEHOLDERS["wsl-FedoraLinux-44"], remoteHost: "wsl-FedoraLinux-44" }],
      expectReuse: undefined,
    },
    {
      name: "reuses a same-host displayed workspace with matching remoteHost",
      existing: [{ workspaceId: "ws-suse", path: NATIVE, localPath: PLACEHOLDERS["wsl-openSUSE-Tumbleweed"], remoteHost: "wsl-openSUSE-Tumbleweed" }],
      expectReuse: "ws-suse",
    },
    {
      name: "reuses a same-host raw placeholder workspace",
      existing: [{ workspaceId: "ws-raw", path: PLACEHOLDERS["wsl-openSUSE-Tumbleweed"] }],
      expectReuse: "ws-raw",
    },
    {
      name: "does not reuse a displayed path that carries no host metadata",
      existing: [{ workspaceId: "ws-legacy", path: NATIVE }],
      expectReuse: undefined,
    },
    {
      name: "does not reuse ambiguous same-host displayed workspaces",
      existing: [
        { workspaceId: "ws-a", path: NATIVE, localPath: "C:\\a", remoteHost: "wsl-openSUSE-Tumbleweed" },
        { workspaceId: "ws-b", path: NATIVE, localPath: "C:\\b", remoteHost: "wsl-openSUSE-Tumbleweed" },
      ],
      expectReuse: undefined,
    },
  ];
  for (const scenario of scenarios) {
    const { module: client, sandbox } = loadClient();
    const items = scenario.existing.map((item) => ({ ...item }));
    /** @type {string[]} */
    const createdPaths = [];
    /** @type {string[]} */
    const archived = [];
    /** @type {Array<{ workspaceId: string, agentPreset?: string }>} */
    const createdSessions = [];
    const markerHost = new Map(scenario.existing.map((item) => [item.workspaceId, markerHostOfItem(item)]));
    /** @type {string | undefined} */
    let activeSessionWorkspace;
    /** @type {string | undefined} */
    let selectedHost;
    /** @type {Array<{ url: string, init: any }>} */
    const requests = [];
    sandbox.fetch = async (/** @type {string} */ url, /** @type {any} */ init = {}) => {
      requests.push({ url, init });
      const json = (/** @type {unknown} */ body, /** @type {number} */ status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (url === "/api/wsl-env/status") return json({ distros: ["FedoraLinux-44", "openSUSE-Tumbleweed"] });
      if (url === "/api/wsl-env/remote-workspaces/runtime") return json({ runtime: [] });
      if (url === "/api/wsl-env/remote-workspaces/prepare") return json({ ok: true });
      if (url === "/api/wsl-env/remote-workspaces") {
        selectedHost = body.host;
        return json({ path: PLACEHOLDERS[/** @type {keyof typeof PLACEHOLDERS} */ (body.host)], remoteCwd: body.remoteCwd, created: true }, 201);
      }
      if (url === "/api/wsl-env/remote-workspaces/bind") {
        const recorded = activeSessionWorkspace === undefined ? undefined : markerHost.get(activeSessionWorkspace);
        if (recorded !== body.host) return json({ error: `WSL_WORKSPACE_DISTRO_MISMATCH: execution host ${JSON.stringify(body.host)} does not match remote-workspace marker host ${JSON.stringify(recorded)}` }, 409);
        return json({ ok: true });
      }
      return json({ error: `unexpected request ${url}` }, 500);
    };
    const workspaces = {
      list: { getSnapshot: () => ({ items }), subscribe: () => () => {} },
      create: async (/** @type {{ path: string }} */ input) => {
        createdPaths.push(input.path);
        const workspaceId = `ws-created-${createdPaths.length}`;
        markerHost.set(workspaceId, hostOfPlaceholder(input.path));
        items.push({ workspaceId, path: input.path });
        return { workspaceId };
      },
      delete: async (/** @type {string} */ id) => { archived.push(`delete:${id}`); return true; },
      archiveSession: async (/** @type {string} */ id) => { archived.push(`archive:${id}`); },
    };
    const sessions = {
      create: async (/** @type {{ workspaceId: string, agentPreset?: string }} */ input) => {
        createdSessions.push(input);
        activeSessionWorkspace = input.workspaceId;
        return "s-new";
      },
    };
    const harness = makeCtx({ services: { "remote:execHostOption": {}, workspaces, sessions } });
    client.apply(harness.ctx);
    const entry = harness.registrations.find((candidate) => candidate.spec.name === "main" && candidate.spec.key === "wsl-remote-workspace-entry");
    assert.ok(entry !== undefined, `${scenario.name}: fallback wizard registered`);
    const element = entry.render({});
    assert.equal(typeof element?.type, "function");
    const mounted = mountComponent(element.type, element.props);
    try {
      await mounted.settle(30);
      const select = findElement(mounted.current(), (/** @type {any} */ candidate) => candidate?.type === "select");
      assert.ok(select !== undefined, `${scenario.name}: distro select renders`);
      select.props.onChange({ target: { value: "openSUSE-Tumbleweed" } });
      await mounted.settle(30);
      const input = findElement(mounted.current(), (/** @type {any} */ candidate) => candidate?.type === "input");
      assert.ok(input !== undefined, `${scenario.name}: cwd input renders`);
      input.props.onChange({ target: { value: NATIVE } });
      await mounted.settle(30);
      click(mounted.current(), "创建并添加工作区");
      let shown = "";
      for (let round = 0; round < 40; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await mounted.settle(30);
        shown = texts(mounted.current()).join("\n");
        if (shown.includes("工作区和远程会话已创建") || shown.includes("WSL_WORKSPACE_DISTRO_MISMATCH")) break;
      }
      assert.doesNotMatch(shown, /WSL_WORKSPACE_DISTRO_MISMATCH/u, `${scenario.name}: no host mismatch`);
      assert.match(shown, /工作区和远程会话已创建/u, `${scenario.name}: creation completes`);
      assert.equal(createdSessions.length, 1, `${scenario.name}: one session created`);
      assert.equal(createdSessions[0]?.agentPreset, "wsl-exec-host");
      const bind = requests.find((request) => request.url === "/api/wsl-env/remote-workspaces/bind");
      assert.ok(bind !== undefined, `${scenario.name}: bind request sent`);
      const bindBody = JSON.parse(bind.init.body);
      assert.deepEqual([bindBody.host, bindBody.remoteCwd], ["wsl-openSUSE-Tumbleweed", NATIVE]);
      if (scenario.expectReuse === undefined) {
        assert.deepEqual(createdPaths, [PLACEHOLDERS["wsl-openSUSE-Tumbleweed"]], `${scenario.name}: creates the openSUSE placeholder workspace`);
        assert.equal(createdSessions[0]?.workspaceId, "ws-created-1");
      } else {
        assert.deepEqual(createdPaths, [], `${scenario.name}: reuses without creating`);
        assert.equal(createdSessions[0]?.workspaceId, scenario.expectReuse);
      }
      assert.deepEqual(archived, [], `${scenario.name}: successful run does not roll back`);
      assert.equal(selectedHost, "wsl-openSUSE-Tumbleweed");
    } finally {
      mounted.unmount();
    }
  }
});

test("session-header VS Code menu appears for Layer B placeholders and posts the placeholder path", async () => {
  const placeholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\project";
  /** @type {Array<{ url: string, body: string }>} */
  const posted = [];
  const harness = makeCtx({ sessions: { s1: { cwd: placeholder } } });
  const { module: client, sandbox } = loadClient();
  sandbox.fetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
    posted.push({ url: String(url), body: String(init?.body ?? "") });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  client.apply(harness.ctx);
  const menu = harness.menus.find((entry) => entry.id === "wsl-env.openInVSCode");
  assert.ok(menu !== undefined);
  const items = menu.resolve({ sessionId: "s1" });
  assert.equal(items.length, 1);
  assert.equal(items[0].id, "vscode");
  await items[0].run();
  assert.deepEqual(posted, [{ url: OPEN_IN_APP_PATH, body: JSON.stringify({ path: placeholder }) }]);
});

test("session-header VS Code menu prefers localPath when cwd is rewritten to native POSIX", async () => {
  const placeholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\project";
  /** @type {Array<{ url: string, body: string }>} */
  const posted = [];
  const harness = makeCtx({ sessions: { s1: { cwd: "/home/you/project", localPath: placeholder } } });
  const { module: client, sandbox } = loadClient();
  sandbox.fetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
    posted.push({ url: String(url), body: String(init?.body ?? "") });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  client.apply(harness.ctx);
  const menu = harness.menus.find((entry) => entry.id === "wsl-env.openInVSCode");
  assert.ok(menu !== undefined);
  const items = menu.resolve({ sessionId: "s1" });
  assert.equal(items.length, 1);
  await items[0].run();
  assert.deepEqual(posted, [{ url: OPEN_IN_APP_PATH, body: JSON.stringify({ path: placeholder }) }]);
});

test("mode banner surfaces changeCaptureError when remote change capture failed", async () => {
  const placeholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\project";
  const harness = accessHarness({ locale: "en", summary: { cwd: placeholder }, preset: "wsl-exec-host" });
  harness.setModeSnapshot(modeSnapshot({
    sessions: [modeSession({ type: "wsl-b", workspaceMode: "wsl-b", changeCaptureError: "git timed out" })],
  }));
  const banner = harness.modeBanner();
  await banner.settle();
  const shown = texts(banner.current()).join(" ");
  assert.match(shown, /Change summary capture failed for this session \(git timed out\)/u);
  banner.unmount();
});
