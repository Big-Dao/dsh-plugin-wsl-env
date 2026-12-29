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
import { createHookRuntime } from "./react-hook-runtime.mjs";

/**
 * @param {string} distro
 * @returns {WslPolicyState}
 */
const policyWithBase = (distro = "") => ({
  distro,
  sessionSandbox: "auto",
  agentBackend: "auto",
  execHostSandboxMode: /** @type {const} */ ("workspace-write"),
  writableRoots: [],
  writableRootsByDistro: {},
  denyReads: [],
  allowDevices: [],
  socketIsolation: "off",
  interopVisibility: "visible",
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
    devices: /** @type {const} */ (["kvm"]),
    postures: {
      standard: { socketIsolation: "off", interopVisibility: "visible", networkIsolation: "inherit" },
      balanced: { socketIsolation: "session-bus", interopVisibility: "visible", networkIsolation: "inherit" },
      strict: { socketIsolation: "strict", interopVisibility: "masked", networkIsolation: "inherit" },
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
 * @param {string} label
 */
const findChip = (tree, label) => findAll(tree, (el) => el.type === "button" && JSON.stringify(el.props.children).includes(label))[0];

/**
 * @param {unknown} tree
 * @param {string} ariaLabel
 */
const findSelect = (tree, ariaLabel) => findAll(tree, (el) => el.type === "select" && el.props["aria-label"] === ariaLabel)[0];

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

test("interopVisibility governs the saved payload and revision round-trips", async () => {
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
      };
      revision = "rev-2";
      return jsonResponse({ ...viewReply(policy, revision, true), ok: true, restartHint: true });
    }
    return jsonResponse(viewReply(policy, revision, true));
  }, async () => {
    const card = mountPolicyCard({ distros: ["Ubuntu"] });
    await card.settle();
    assert.equal(findAll(card.tree(), (el) => el.type === "input" && el.props.type === "checkbox").length, 0, "the legacy mask checkbox is gone; interopVisibility is the only control");
    const interop = findSelect(card.tree(), "policy.interopLabel");
    assert.ok(interop !== undefined);
    assert.equal(interop.props.value, "masked");
    change(interop, "visible");
    await card.settle();
    const interopAgain = findSelect(card.tree(), "policy.interopLabel");
    assert.equal(interopAgain?.props.value, "visible");
    change(interopAgain, "disabled");
    await card.settle();
    assert.equal(findSelect(card.tree(), "policy.interopLabel")?.props.value, "disabled");

    const save = findButton(card.tree(), "policy.save");
    assert.ok(save !== undefined);
    assert.equal(save.props.disabled, false);
    click(save);
    await card.settle();
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.expectedRevision, "rev-1");
    assert.equal(posts[0]?.interopVisibility, "disabled", "the payload persists the interop stance");
    assert.equal(Object.hasOwn(posts[0] ?? {}, "maskWindowsDrive"), false, "the payload does not carry the removed boolean alias");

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

test("saving visible interop persists only the interop stance", async () => {
  /** @type {Array<Record<string, unknown>>} */
  const posts = [];
  let policy = policyWithBase();
  let revision = "rev-v";
  await withFetch(async (url, init) => {
    if (init?.method === "POST") {
      const body = /** @type {Record<string, unknown>} */ (JSON.parse(String(init.body ?? "{}")));
      posts.push(body);
      revision = "rev-w";
      policy = {
        ...policyWithBase(typeof body.distro === "string" ? body.distro : ""),
        interopVisibility: /** @type {WslPolicyState["interopVisibility"]} */ (body.interopVisibility ?? "visible"),
      };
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
    assert.equal(posts[0]?.interopVisibility, "visible", "visible interop is persisted through the canonical key");
    assert.equal(Object.hasOwn(posts[0] ?? {}, "maskWindowsDrive"), false, "the removed boolean alias is never persisted");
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

test("execHostSandboxMode warns and confirms when switching to danger-full-access", async () => {
  /** @type {Array<Record<string, unknown>>} */
  const posts = [];
  /** @type {WslPolicyState} */
  let policy = policyWithBase();
  let revision = "rev-outer-1";
  await withFetch(async (_url, init) => {
    if (init?.method === "POST") {
      const body = /** @type {Record<string, unknown>} */ (JSON.parse(String(init.body ?? "{}")));
      posts.push(body);
      policy = {
        ...policyWithBase(typeof body.distro === "string" ? body.distro : ""),
        execHostSandboxMode: /** @type {WslPolicyState["execHostSandboxMode"]} */ (body.execHostSandboxMode ?? "workspace-write"),
      };
      revision = `rev-outer-${posts.length + 1}`;
      return jsonResponse({ ...viewReply(policy, revision, true), ok: true, restartHint: true });
    }
    return jsonResponse(viewReply(policy, revision, false));
  }, async () => {
    const card = mountPolicyCard({ distros: ["Ubuntu"] });
    await card.settle();
    const outerSelect = findSelect(card.tree(), "policy.execHostSandboxLabel");
    assert.ok(outerSelect !== undefined);
    assert.equal(outerSelect.props.value, "workspace-write");

    change(outerSelect, "danger-full-access");
    await card.settle();
    assert.ok(
      findAll(card.tree(), (el) => el.props.role === "note" && JSON.stringify(el.props.children).includes("policy.execHostSandboxDangerWarn")).length === 1,
      "risk note is visible when danger-full-access is selected",
    );

    click(findButton(card.tree(), "policy.save"));
    await card.settle();
    assert.equal(posts.length, 0, "first click asks for confirmation before saving");
    const confirmText = JSON.stringify(findAll(card.tree(), (el) => el.type === "span"));
    assert.ok(confirmText.includes("policy.saveDangerOuterConfirm"), "confirmation explains outer hardening trade-off");

    click(findButton(card.tree(), "policy.confirmSave"));
    await card.settle();
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.execHostSandboxMode, "danger-full-access");
    assert.equal(posts[0]?.expectedRevision, "rev-outer-1");

    // Subsequent edits while already danger-full-access do not re-prompt.
    change(findSelect(card.tree(), "policy.distroLabel"), "Ubuntu");
    await card.settle();
    click(findButton(card.tree(), "policy.save"));
    await card.settle();
    assert.equal(posts.length, 2);
    assert.equal(posts[1]?.execHostSandboxMode, "danger-full-access");

    // Switching back to workspace-write clears the warning and saves immediately.
    change(findSelect(card.tree(), "policy.execHostSandboxLabel"), "workspace-write");
    await card.settle();
    assert.equal(
      findAll(card.tree(), (el) => el.props.role === "note" && JSON.stringify(el.props.children).includes("policy.execHostSandboxDangerWarn")).length,
      0,
    );
    click(findButton(card.tree(), "policy.save"));
    await card.settle();
    assert.equal(posts.length, 3);
    assert.equal(posts[2]?.execHostSandboxMode, "workspace-write");
  });
});

test("allowDevices toggles KVM chip, warns, confirms on first enable, and clears cleanly on disable", async () => {
  /** @type {Array<Record<string, unknown>>} */
  const posts = [];
  /** @type {WslPolicyState} */
  let policy = policyWithBase();
  let revision = "rev-dev-1";
  await withFetch(async (_url, init) => {
    if (init?.method === "POST") {
      const body = /** @type {Record<string, unknown>} */ (JSON.parse(String(init.body ?? "{}")));
      posts.push(body);
      policy = {
        ...policyWithBase(typeof body.distro === "string" ? body.distro : ""),
        allowDevices: Array.isArray(body.allowDevices) ? /** @type {AllowedDeviceName[]} */ (body.allowDevices) : [],
      };
      revision = `rev-dev-${posts.length + 1}`;
      return jsonResponse({ ...viewReply(policy, revision, true), ok: true, restartHint: true });
    }
    return jsonResponse(viewReply(policy, revision, false));
  }, async () => {
    const card = mountPolicyCard({ distros: ["Ubuntu"] });
    await card.settle();
    const kvmChip = findChip(card.tree(), "policy.device.kvm");
    assert.ok(kvmChip !== undefined);
    assert.equal(kvmChip.props["aria-pressed"], false);

    click(kvmChip);
    await card.settle();
    assert.equal(findChip(card.tree(), "policy.device.kvm")?.props["aria-pressed"], true);
    assert.equal(
      findAll(card.tree(), (el) => el.props.role === "note" && JSON.stringify(el.props.children).includes("policy.allowDevicesWarn")).length,
      1,
    );

    click(findButton(card.tree(), "policy.save"));
    await card.settle();
    assert.equal(posts.length, 0, "first enable requires confirmation before saving");
    const confirmText = JSON.stringify(findAll(card.tree(), (el) => el.type === "span"));
    assert.ok(confirmText.includes("policy.saveAllowDevicesConfirm"));

    // Toggling KVM back off before confirming clears the confirmation bar.
    click(findChip(card.tree(), "policy.device.kvm"));
    await card.settle();
    assert.equal(findButton(card.tree(), "policy.confirmSave"), undefined);
    assert.equal(
      findAll(card.tree(), (el) => el.props.role === "note" && JSON.stringify(el.props.children).includes("policy.allowDevicesWarn")).length,
      0,
    );

    // Re-enable, confirm, and verify POST carries allowDevices: ["kvm"].
    click(findChip(card.tree(), "policy.device.kvm"));
    await card.settle();
    click(findButton(card.tree(), "policy.save"));
    await card.settle();
    click(findButton(card.tree(), "policy.confirmSave"));
    await card.settle();
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0]?.allowDevices, ["kvm"]);
    assert.equal(posts[0]?.expectedRevision, "rev-dev-1");

    // Subsequent unrelated edits while KVM is already saved do not re-prompt.
    change(findSelect(card.tree(), "policy.distroLabel"), "Ubuntu");
    await card.settle();
    click(findButton(card.tree(), "policy.save"));
    await card.settle();
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[1]?.allowDevices, ["kvm"]);

    // Disabling KVM hides the warning and saves immediately.
    click(findChip(card.tree(), "policy.device.kvm"));
    await card.settle();
    assert.equal(
      findAll(card.tree(), (el) => el.props.role === "note" && JSON.stringify(el.props.children).includes("policy.allowDevicesWarn")).length,
      0,
    );
    click(findButton(card.tree(), "policy.save"));
    await card.settle();
    assert.equal(posts.length, 3);
    assert.deepEqual(posts[2]?.allowDevices, []);
  });
});
