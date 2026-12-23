/**
 * Hook-simulation regression tests for `client/policy-card.js` (#173 items 3,4):
 * the policy revision round-trip, interop/mask semantics, stale-probe detection
 * cleanup, and post-unmount state guards.
 *
 * The component is run for real against a minimal hooks runtime, like the rest
 * of the client tests, with the policy route stubbed through `fetch`.
 *
 *   node --test test/policy-card-173.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createPolicyCard } from "../client/policy-card.js";

/** @typedef {{ value?: unknown, deps?: readonly unknown[], cleanup?: () => void, current?: unknown }} HookSlot */

/**
 * @param {readonly unknown[] | undefined} previous
 * @param {readonly unknown[]} next
 * @returns {boolean}
 */
const sameDeps = (previous, next) => Array.isArray(previous) && previous.length === next.length
  && previous.every((value, index) => Object.is(value, next[index]));

/**
 * Minimal hooks runtime with state slots, refs, passive effects, and a setter
 * call counter so an unmounted component can be proven to stop touching state.
 * @param {() => void} onChange - called when a state slot changes.
 */
const createHookRuntime = (onChange) => {
  /** @type {HookSlot[]} */
  const hooks = [];
  let cursor = 0;
  /** @type {Array<{ index: number, run: () => unknown, cleanup?: () => void }>} */
  let pending = [];
  let calls = 0;
  /**
   * @template T
   * @param {T | (() => T)} initial
   */
  const useState = (initial) => {
    const index = cursor;
    cursor += 1;
    if (hooks[index] === undefined) {
      hooks[index] = { value: typeof initial === "function" ? /** @type {() => T} */ (initial)() : initial };
    }
    const slot = /** @type {{ value: T }} */ (hooks[index]);
    /**
     * @param {T | ((prev: T) => T)} next
     */
    const set = (next) => {
      calls += 1;
      const value = typeof next === "function" ? /** @type {(prev: T) => T} */ (next)(slot.value) : next;
      if (Object.is(value, slot.value)) return;
      slot.value = value;
      onChange();
    };
    return /** @type {[T, (next: T | ((prev: T) => T)) => void]} */ ([slot.value, set]);
  };
  /**
   * @param {() => unknown} run
   * @param {readonly unknown[]} [deps]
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
   * @template T
   * @param {T} initial
   */
  const useRef = (initial) => {
    const index = cursor;
    cursor += 1;
    if (hooks[index] === undefined) hooks[index] = { current: initial };
    return /** @type {{ current: T }} */ (hooks[index]);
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
        const slot = hooks[effect.index];
        if (slot !== undefined) {
          slot.cleanup = typeof cleanup === "function" ? /** @type {() => void} */ (cleanup) : undefined;
        }
      }
    },
    unmount() {
      for (const slot of hooks) {
        if (typeof slot.cleanup === "function") slot.cleanup();
      }
    },
    get setStateCalls() {
      return calls;
    },
  };
};

/**
 * @param {string} distro
 * @returns {WslPolicyState}
 */
const policyWithBase = (distro = "") => ({
  distro,
  sessionSandbox: "auto",
  agentBackend: "auto",
  writableRoots: [],
  writableRootsByDistro: {},
  denyReads: [],
  socketIsolation: "off",
  interopVisibility: "visible",
  maskWindowsDrive: false,
  networkIsolation: "inherit",
});

/**
 * @param {WslPolicyState} policy
 * @param {string} revision
 * @param {boolean} [hasOverrides]
 */
const viewReply = (policy, revision, hasOverrides = false) => ({
  policy,
  posture: "standard",
  presets: {
    caches: [{ id: "npm", paths: ["~/.npm"] }],
    denyReads: [{ id: "ssh", paths: ["~/.ssh"] }],
    postures: {
      standard: { socketIsolation: "off", interopVisibility: "visible", maskWindowsDrive: false, networkIsolation: "inherit" },
      balanced: { socketIsolation: "session-bus", interopVisibility: "visible", maskWindowsDrive: false, networkIsolation: "inherit" },
      strict: { socketIsolation: "strict", interopVisibility: "masked", maskWindowsDrive: true, networkIsolation: "inherit" },
    },
  },
  patchPath: "/tmp/cordis.patch.yml",
  writable: true,
  hasOverrides,
  drifts: [],
  nestedRowIds: [],
  revision,
});

/**
 * @param {unknown} body
 * @param {number} [status]
 */
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

/** @returns {{ promise: Promise<Response>, resolve: (value: Response) => void, reject: (reason?: unknown) => void }} */
const deferredResponse = () => {
  /** @type {(value: Response) => void} */
  let resolve = () => {};
  /** @type {(reason?: unknown) => void} */
  let reject = () => {};
  /** @type {Promise<Response>} */
  const promise = new Promise((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
};

/**
 * Install a fetch stub for the duration of one test body.
 * @param {(url: string, init?: RequestInit) => Promise<Response>} handler - fake fetch.
 * @param {() => Promise<void>} body - test body.
 */
const withFetch = async (handler, body) => {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  };
  try {
    await body();
  } finally {
    globalThis.fetch = original;
  }
};

/**
 * @param {unknown} node
 * @param {(node: { type: unknown, props: Record<string, unknown> }) => boolean} predicate
 * @param {Array<{ type: unknown, props: Record<string, unknown> }>} [found]
 */
const findAll = (node, predicate, found = []) => {
  if (node === null || node === undefined || typeof node !== "object") return found;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, found);
    return found;
  }
  const element = /** @type {{ type: unknown, props?: Record<string, unknown> }} */ (node);
  const props = element.props ?? {};
  if (predicate({ type: element.type, props })) found.push({ type: element.type, props });
  findAll(props.children, predicate, found);
  return found;
};

/**
 * Expand the function components (except the leaf UI primitives) once so the
 * card's nested sections are visible as plain elements.
 * @param {unknown} node
 * @returns {unknown}
 */
const expand = (node) => {
  if (node === null || node === undefined || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expand);
  const element = /** @type {{ type: unknown, props?: Record<string, unknown> }} */ (node);
  const props = element.props ?? {};
  if (typeof element.type === "function") {
    if (element.type.name === "PathPresetSection") {
      return expand(element.type(props));
    }
    if (element.type.name === "Btn" || element.type.name === "Pill" || element.type.name === "Card") {
      return { ...element, props: { ...props, children: expand(props.children) } };
    }
    return expand(element.type(props));
  }
  return { ...element, props: { ...props, children: expand(props.children) } };
};

/**
 * Mount the real PolicyCard with the hook runtime.
 * @param {{ distros: string[], onDirsCreated?: (distro: string) => void }} props - card props.
 */
const mountPolicyCard = (props) => {
  let dirty = false;
  /** @type {unknown} */
  let element;
  const runtime = createHookRuntime(() => { dirty = true; });
  const React = /** @type {ReactApi} */ ({
    createElement: (/** @type {unknown} */ type, /** @type {Record<string, unknown> | null} */ rawProps, /** @type {unknown[]} */ ...children) => ({
      type,
      props: { ...(rawProps ?? {}), children },
    }),
    useState: (initial) => runtime.useState(initial),
    useEffect: (effect, deps) => runtime.useEffect(effect, deps),
    useRef: (initial) => runtime.useRef(initial),
  });
  /** @type {(props: Record<string, unknown>) => unknown} */
  const Btn = (btnProps) => ({ type: "button", props: btnProps });
  /** @type {(props: Record<string, unknown>) => unknown} */
  const Pill = (pillProps) => ({ type: "pill", props: pillProps });
  /** @type {(props: Record<string, unknown>) => unknown} */
  const Card = (cardProps) => ({ type: "div", props: cardProps });
  const ui = /** @type {ReturnType<typeof import("../client/ui.js").createUi>} */ (
    /** @type {unknown} */ ({ Pill, Btn, Card, styles: {} })
  );
  const PolicyCard = createPolicyCard(React, ui);
  /** @type {(key: string, params?: Record<string, unknown>) => string} */
  const t = (key, params) => params === undefined ? key : `${key}:${JSON.stringify(params)}`;
  const fullProps = { ...props, t };
  const render = () => {
    runtime.begin();
    element = PolicyCard(fullProps);
    runtime.commit();
  };
  render();
  return {
    runtime,
    tree: () => expand(element),
    /** @param {number} [rounds] */
    settle: async (rounds = 40) => {
      for (let index = 0; index < rounds; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (!dirty) return;
        dirty = false;
        render();
      }
      throw new Error("PolicyCard did not settle");
    },
    unmount: () => runtime.unmount(),
  };
};

/**
 * @param {unknown} tree
 * @param {string} label
 */
const findButton = (tree, label) => findAll(tree, (el) => el.props.label === label)[0];

/**
 * @param {unknown} tree
 * @param {string} ariaLabel
 */
const findSelect = (tree, ariaLabel) => findAll(tree, (el) => el.type === "select" && el.props["aria-label"] === ariaLabel)[0];

/** @param {unknown} tree */
const findCheckbox = (tree) => findAll(tree, (el) => el.type === "input" && el.props.type === "checkbox")[0];

/**
 * Invoke one element's click handler.
 * @param {{ props: Record<string, unknown> } | undefined} element - button element.
 */
const click = (element) => {
  const handler = element?.props.onClick;
  if (typeof handler === "function") handler();
};

/**
 * Invoke one element's change handler with a string value.
 * @param {{ props: Record<string, unknown> } | undefined} element - input/select element.
 * @param {string} value - the new value.
 */
const change = (element, value) => {
  const handler = element?.props.onChange;
  if (typeof handler === "function") handler({ target: { value } });
};

/** Wait one event-loop turn so microtasks and effect commits run. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a mid-probe scope change never leaves detectCaches stuck detecting", async () => {
  const detectReply = deferredResponse();
  let detectCalls = 0;
  await withFetch(async (url) => {
    if (url.includes("detect=1")) {
      detectCalls += 1;
      return detectReply.promise;
    }
    return jsonResponse(viewReply(policyWithBase(), "rev-1"));
  }, async () => {
    const card = mountPolicyCard({ distros: ["Ubuntu", "Debian"] });
    await card.settle();
    const start = findButton(card.tree(), "policy.detect");
    assert.ok(start !== undefined);
    click(start);
    await card.settle();
    assert.equal(detectCalls, 1);
    assert.ok(findButton(card.tree(), "policy.detecting") !== undefined, "the probe locked the controls");
    const scope = findSelect(card.tree(), "policy.scopeLabel");
    assert.ok(scope !== undefined);
    change(scope, "Ubuntu");
    await card.settle();
    const afterSwitch = findButton(card.tree(), "policy.detect");
    assert.ok(afterSwitch !== undefined, "the button is out of the detecting state after a scope change");
    assert.equal(afterSwitch.props.disabled, false, "controls are unlocked again");
    detectReply.resolve(jsonResponse({ distro: "Debian", detectedPresets: ["npm"], detectedPaths: ["~/.npm"] }));
    await tick();
    await card.settle();
    const finalButton = findButton(card.tree(), "policy.detect");
    assert.ok(finalButton !== undefined);
    assert.equal(finalButton.props.disabled, false, "the stale probe completion still clears detecting");
    const notices = findAll(card.tree(), (el) => el.props.role === "status" || el.props.role === "alert");
    assert.equal(notices.some((el) => JSON.stringify(el.props.children).includes("policy.detectDone")), false, "the stale answer did not mutate the current scope");
  });
});

test("interopVisibility governs the mask checkbox and the saved payload and revision round-trips", async () => {
  /** @type {Array<Record<string, unknown>>} */
  const posts = [];
  /** @type {WslPolicyState} */
  let policy = { ...policyWithBase(), interopVisibility: "masked" };
  let revision = "rev-1";
  await withFetch(async (url, init) => {
    if (url.includes("detect=1")) return jsonResponse({ distro: "Ubuntu", detectedPresets: [], detectedPaths: [] });
    if (init?.method === "POST") {
      const body = /** @type {Record<string, unknown>} */ (JSON.parse(String(init.body ?? "{}")));
      posts.push(body);
      if (body.action === "reset") {
        policy = policyWithBase();
        revision = "rev-3";
        return jsonResponse({ ...viewReply(policy, revision, false), ok: true, restartHint: true });
      }
      policy = {
        ...policyWithBase(typeof body.distro === "string" ? body.distro : ""),
        interopVisibility: /** @type {WslPolicyState["interopVisibility"]} */ (body.interopVisibility ?? "visible"),
        maskWindowsDrive: body.maskWindowsDrive === true,
      };
      revision = "rev-2";
      return jsonResponse({ ...viewReply(policy, revision, true), ok: true, restartHint: true });
    }
    return jsonResponse(viewReply(policy, revision, true));
  }, async () => {
    const card = mountPolicyCard({ distros: ["Ubuntu"] });
    await card.settle();
    let checkbox = findCheckbox(card.tree());
    assert.ok(checkbox !== undefined);
    assert.equal(checkbox.props.checked, true, "masked interop shows the effective mask even with the legacy boolean false");
    assert.equal(checkbox.props.disabled, true, "the explicit interop stance governs the checkbox");
    const interop = findSelect(card.tree(), "policy.interopLabel");
    assert.ok(interop !== undefined);
    change(interop, "visible");
    await card.settle();
    checkbox = findCheckbox(card.tree());
    assert.equal(checkbox?.props.checked, false);
    assert.equal(checkbox?.props.disabled, true);
    const interopAgain = findSelect(card.tree(), "policy.interopLabel");
    change(interopAgain, "disabled");
    await card.settle();
    checkbox = findCheckbox(card.tree());
    assert.equal(checkbox?.props.checked, true);
    assert.equal(checkbox?.props.disabled, true);

    const save = findButton(card.tree(), "policy.save");
    assert.ok(save !== undefined);
    assert.equal(save.props.disabled, false);
    click(save);
    await card.settle();
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.expectedRevision, "rev-1");
    assert.equal(posts[0]?.maskWindowsDrive, true, "the payload persists the effective mask");

    const reset = findButton(card.tree(), "policy.reset");
    assert.ok(reset !== undefined);
    click(reset);
    await card.settle();
    const confirm = findButton(card.tree(), "policy.confirmReset");
    assert.ok(confirm !== undefined);
    click(confirm);
    await card.settle();
    assert.equal(posts.length, 2);
    assert.equal(posts[1]?.action, "reset");
    assert.equal(posts[1]?.expectedRevision, "rev-2", "reset uses the revision returned by the save");
  });
});

test("saving with visible interop writes maskWindowsDrive false instead of a contradictory true", async () => {
  /** @type {Array<Record<string, unknown>>} */
  const posts = [];
  let policy = policyWithBase();
  let revision = "rev-v";
  await withFetch(async (url, init) => {
    if (init?.method === "POST") {
      const body = /** @type {Record<string, unknown>} */ (JSON.parse(String(init.body ?? "{}")));
      posts.push(body);
      revision = "rev-w";
      policy = { ...policyWithBase(typeof body.distro === "string" ? body.distro : ""), maskWindowsDrive: body.maskWindowsDrive === true };
      return jsonResponse({ ...viewReply(policy, revision, true), ok: true, restartHint: true });
    }
    return jsonResponse(viewReply(policy, revision, true));
  }, async () => {
    const card = mountPolicyCard({ distros: ["Ubuntu"] });
    await card.settle();
    const distro = findSelect(card.tree(), "policy.distroLabel");
    assert.ok(distro !== undefined);
    change(distro, "Ubuntu");
    await card.settle();
    const save = findButton(card.tree(), "policy.save");
    assert.ok(save !== undefined);
    click(save);
    await card.settle();
    assert.equal(posts[0]?.maskWindowsDrive, false, "visible interop must not persist maskWindowsDrive: true");
    assert.equal(posts[0]?.expectedRevision, "rev-v");
  });
});

test("async load/save/mkdir/reset never setState after unmount", async () => {
  // loadPolicy catch: reject the initial GET after unmount.
  {
    const initial = deferredResponse();
    await withFetch(async () => initial.promise, async () => {
      const card = mountPolicyCard({ distros: ["Ubuntu"] });
      await tick();
      card.unmount();
      const before = card.runtime.setStateCalls;
      initial.reject(new Error("offline"));
      await tick();
      assert.equal(card.runtime.setStateCalls, before, "loadPolicy catch stays silent after unmount");
    });
  }

  // savePolicy (success + failure): POST resolves/rejects after unmount.
  for (const mode of /** @type {const} */ (["resolve", "reject"])) {
    const postReply = deferredResponse();
    await withFetch(async (_url, init) => {
      if (init?.method === "POST") return postReply.promise;
      return jsonResponse(viewReply({ ...policyWithBase(), interopVisibility: "masked" }, "rev-1"));
    }, async () => {
      const card = mountPolicyCard({ distros: ["Ubuntu"] });
      await card.settle();
      click(findButton(card.tree(), "policy.save"));
      await tick();
      card.unmount();
      const before = card.runtime.setStateCalls;
      if (mode === "resolve") {
        postReply.resolve(jsonResponse({ ...viewReply(policyWithBase(), "rev-2"), ok: true, restartHint: true }));
      } else {
        postReply.reject(new Error("save failed"));
      }
      await tick();
      assert.equal(card.runtime.setStateCalls, before, `savePolicy ${mode} stays silent after unmount`);
    });
  }

  // mkdirDirs: the mkdir POST answers after unmount.
  {
    const mkdirReply = deferredResponse();
    await withFetch(async (_url, init) => {
      if (init?.method === "POST") return mkdirReply.promise;
      return jsonResponse(viewReply({ ...policyWithBase(), writableRoots: ["~/.npm"] }, "rev-1"));
    }, async () => {
      const card = mountPolicyCard({ distros: ["Ubuntu"] });
      await card.settle();
      click(findButton(card.tree(), "policy.mkdirBtn"));
      await tick();
      card.unmount();
      const before = card.runtime.setStateCalls;
      mkdirReply.resolve(jsonResponse({ ok: true, distro: "Ubuntu", created: ["~/.npm"], existing: [], rejected: [] }));
      await tick();
      assert.equal(card.runtime.setStateCalls, before, "mkdirDirs stays silent after unmount");
    });
  }

  // resetPolicy: the reset POST answers after unmount.
  {
    const resetReply = deferredResponse();
    await withFetch(async (_url, init) => {
      if (init?.method === "POST") return resetReply.promise;
      return jsonResponse(viewReply(policyWithBase(), "rev-1", true));
    }, async () => {
      const card = mountPolicyCard({ distros: ["Ubuntu"] });
      await card.settle();
      click(findButton(card.tree(), "policy.reset"));
      await card.settle();
      click(findButton(card.tree(), "policy.confirmReset"));
      await tick();
      card.unmount();
      const before = card.runtime.setStateCalls;
      resetReply.resolve(jsonResponse({ ...viewReply(policyWithBase(), "rev-2"), ok: true, restartHint: true }));
      await tick();
      assert.equal(card.runtime.setStateCalls, before, "resetPolicy stays silent after unmount");
    });
  }
});
