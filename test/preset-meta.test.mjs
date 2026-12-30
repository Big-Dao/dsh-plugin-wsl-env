/**
 * Tests for the localized preset display metadata row (#160).
 *
 * The preset registry never translates user-authored metadata, so this row
 * wraps its read methods and maps only the shipped Chinese labels to English
 * for a non-Chinese UI. Operator-customized metadata must pass through
 * untouched, and the registry's methods must be restored on disposal.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import {
  apply,
  installPresetMeta,
  localizePresetDocument,
  localizePresetRow,
} from "../lib/preset-meta.js";
import {
  configureMessagesLocale,
  messagesLocale,
  resetMessagesLocaleForTests,
} from "../lib/messages.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Read one shipped preset declaration from the bundle patch.
 * @param {string} rowId - the top-level declaration row id.
 * @returns {{ name: string, description: string }} its declared display metadata.
 */
function shippedCopy(rowId) {
  const source = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");
  const document = parseDocument(source, {
    customTags: [{ tag: "tag:yaml.org,2002:js", resolve: (/** @type {string} */ value) => value }],
  });
  /** @param {unknown} node - a YAML subtree. @returns {Record<string, any> | undefined} the matching row. */
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) { const found = visit(item); if (found !== undefined) return found; }
      return undefined;
    }
    if (node === null || typeof node !== "object") return undefined;
    const record = /** @type {Record<string, any>} */ (node);
    if (record.id === rowId && record.config !== null && typeof record.config === "object") return record;
    for (const value of Object.values(record)) { const found = visit(value); if (found !== undefined) return found; }
    return undefined;
  };
  const row = visit(document.toJS());
  assert.ok(row !== undefined, `cordis.patch.yml declares ${rowId}`);
  return { name: row.config.name, description: row.config.description };
}

const WSL_COPY = shippedCopy("preset-wsl");
const EXEC_HOST_COPY = shippedCopy("preset-wsl-exec-host");
const WSL_ZH_NAME = WSL_COPY.name;
const WSL_ZH_DESCRIPTION = WSL_COPY.description;
const EXEC_HOST_ZH_NAME = EXEC_HOST_COPY.name;
const EXEC_HOST_ZH_DESCRIPTION = EXEC_HOST_COPY.description;

/** A promise tick that drains the queued microtasks. @returns {Promise<void>} completion. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Minimal shape of the agent-preset registry methods the row wraps. */
class FakeRegistry {
  async list() {
    return [
      { id: "standard" },
      { id: "wsl", name: WSL_ZH_NAME, description: WSL_ZH_DESCRIPTION, order: 1 },
      { id: "wsl-exec-host", name: EXEC_HOST_ZH_NAME, description: EXEC_HOST_ZH_DESCRIPTION, order: 2 },
      { id: "mine", name: "我的模式", description: "自定义描述" },
    ];
  }

  async remoteExportList() {
    return { presets: (await this.list()).map((row) => ({ ...row, isDefault: row.id === "standard" })) };
  }

  /** @param {string} id - the preset id. @returns {Promise<Record<string, unknown>>} one document. */
  async readDocument(id) {
    return { agentPreset: id, content: "plugins: []", name: WSL_ZH_NAME, description: WSL_ZH_DESCRIPTION };
  }

  async compositionInventory() {
    return [{ id: "wsl", name: WSL_ZH_NAME, description: WSL_ZH_DESCRIPTION, isDefault: false, rows: [] }];
  }

  async resolve() {
    return { id: "wsl" };
  }
}

test("localizePresetRow translates only shipped Chinese labels for English", () => {
  const row = { id: "wsl", name: WSL_ZH_NAME, description: WSL_ZH_DESCRIPTION, order: 1 };
  const english = localizePresetRow(row, "en");
  assert.notEqual(english, row, "a changed row is a shallow copy");
  assert.equal(english.name, "WSL environment (legacy)");
  assert.match(english.description, /^Legacy WSL compatibility mode/u);
  assert.equal(english.order, 1, "unrelated fields survive");
  assert.equal(row.name, WSL_ZH_NAME, "the registry's row is not mutated");
  assert.equal(localizePresetRow(row, "zh"), row, "the Chinese UI keeps the declaration's own row");
});

test("localizePresetRow translates the shipped primary WSL display name", () => {
  const row = { id: "wsl-exec-host", name: EXEC_HOST_ZH_NAME, description: EXEC_HOST_ZH_DESCRIPTION };
  const translated = localizePresetRow(row, "en");
  assert.equal(translated.name, "WSL environment");
  assert.match(translated.description, /inside WSL/u);
  assert.match(translated.description, /run_code/u);
  assert.match(translated.description, /some features still limited/u);
  const otherCopy = { id: "wsl-exec-host", name: "旧的中文名", description: EXEC_HOST_ZH_DESCRIPTION };
  assert.deepEqual(localizePresetRow(otherCopy, "en"), onlyDescription(otherCopy), "an unknown name is operator copy");
});

/**
 * A shallow copy with only the description translated — what an operator's custom name should yield.
 * @param {{ id: string, name: string, description: string }} row - the fixture.
 * @returns {{ id: string, name: string, description: string }} expected result.
 */
function onlyDescription(row) {
  return { ...row, description: "Run file tools, bash, and run_code inside WSL; applied automatically for WSL workspaces, with some features still limited." };
}

test("operator-authored metadata and unrelated rows pass through untouched", () => {
  const custom = { id: "wsl", name: "My WSL", description: "Operator copy" };
  assert.equal(localizePresetRow(custom, "en"), custom, "custom name and description are not translated");
  const englishLiteral = { id: "wsl", name: "WSL environment (legacy)" };
  assert.equal(localizePresetRow(englishLiteral, "en"), englishLiteral, "an explicit English name is indistinguishable from operator copy and stays as-is");
  const customName = { id: "wsl", name: "Work in Linux", description: WSL_ZH_DESCRIPTION };
  const mixed = localizePresetRow(customName, "en");
  assert.equal(mixed.name, "Work in Linux", "the custom name stays");
  assert.match(mixed.description, /^Legacy WSL compatibility mode/u, "the still-shipped description translates");
  const other = { id: "mine", name: WSL_ZH_NAME, description: WSL_ZH_DESCRIPTION };
  assert.equal(localizePresetRow(other, "en"), other, "an unknown id is never rewritten");
  const bare = { id: "wsl" };
  assert.equal(localizePresetRow(bare, "en"), bare, "an absent field is not invented");
  assert.equal(localizePresetRow(null, "en"), null);
  assert.equal(localizePresetRow("wsl", "en"), "wsl");
  assert.equal(localizePresetRow({ name: WSL_ZH_NAME }, "en").name, WSL_ZH_NAME, "a row without an id is left alone");
});

test("localizePresetDocument translates the document fields and keeps its content", () => {
  const document = { agentPreset: "wsl", content: "plugins: []", name: WSL_ZH_NAME, description: WSL_ZH_DESCRIPTION };
  const english = localizePresetDocument(document, "en");
  assert.equal(english.name, "WSL environment (legacy)");
  assert.equal(english.content, "plugins: []");
  assert.equal(english.agentPreset, "wsl");
  assert.equal(localizePresetDocument(document, "zh"), document);
  assert.equal(localizePresetDocument(null, "en"), null);
  assert.equal(localizePresetDocument({ agentPreset: "wsl", name: "Mine" }, "en").name, "Mine");
});

test("installPresetMeta localizes every registry read and restores on disposal", async () => {
  configureMessagesLocale("en");
  const registry = new FakeRegistry();
  const prototype = Object.getPrototypeOf(registry);
  const originalList = registry.list;
  const dispose = installPresetMeta(registry);
  try {
    const list = await registry.list();
    assert.equal(list.find((row) => row.id === "wsl")?.name, "WSL environment (legacy)");
    assert.equal(list.find((row) => row.id === "wsl-exec-host")?.name, "WSL environment");
    assert.equal(list.find((row) => row.id === "standard")?.name, undefined);
    assert.equal(list.find((row) => row.id === "mine")?.name, "我的模式");
    const roster = await registry.remoteExportList();
    assert.equal(roster.presets.find((row) => row.id === "wsl")?.name, "WSL environment (legacy)");
    assert.equal(roster.presets.find((row) => row.id === "standard")?.isDefault, true);
    const document = await registry.readDocument("wsl");
    assert.equal(document.name, "WSL environment (legacy)");
    assert.equal(document.content, "plugins: []");
    const inventory = await registry.compositionInventory();
    assert.equal(inventory[0]?.name, "WSL environment (legacy)");
    assert.equal(inventory[0]?.rows.length, 0);
    assert.deepEqual(await registry.resolve(), { id: "wsl" }, "unrelated methods stay untouched");
    configureMessagesLocale("zh");
    assert.equal((await registry.list()).find((row) => row.id === "wsl")?.name, WSL_ZH_NAME, "the wrapper follows the current locale");
  } finally {
    dispose();
  }
  assert.equal(registry.list, originalList, "disposal restores the original method");
  assert.equal(Object.getOwnPropertyDescriptor(registry, "list"), undefined, "the wrapper was an own property");
  assert.equal(Object.getOwnPropertyDescriptor(prototype, "list")?.value, originalList, "the prototype was never modified");
  configureMessagesLocale("en");
  assert.equal((await registry.list()).find((row) => row.id === "wsl")?.name, WSL_ZH_NAME, "after disposal the raw Chinese row is returned");
});

test("installPresetMeta is safe on partial, non-array, and frozen services", async () => {
  const partial = {
    async list() { return "not-an-array"; },
    async remoteExportList() { return { presets: "not-an-array" }; },
    /** @param {string} _id - ignored. @returns {Promise<null>} nothing. */
    async readDocument(_id) { return null; },
  };
  const disposePartial = installPresetMeta(partial);
  try {
    assert.equal(await partial.list(), "not-an-array");
    assert.deepEqual(await partial.remoteExportList(), { presets: "not-an-array" });
    assert.equal(await partial.readDocument("wsl"), null);
  } finally {
    disposePartial();
  }
  const frozen = Object.freeze({ async list() { return []; } });
  const disposeFrozen = installPresetMeta(frozen);
  assert.equal(await frozen.list().then((value) => value.length), 0);
  disposeFrozen();
  const nullService = installPresetMeta(/** @type {any} */ (null));
  nullService();
  const invalidDocument = {
    /** @param {string} _id - ignored. @returns {Promise<string>} a non-object. */
    async readDocument(_id) { return "doc"; },
  };
  const disposeInvalid = installPresetMeta(invalidDocument);
  assert.equal(await invalidDocument.readDocument("wsl"), "doc");
  disposeInvalid();
  const emptyRoster = { async remoteExportList() { return null; }, async compositionInventory() { return "inventory"; } };
  const disposeEmpty = installPresetMeta(emptyRoster);
  assert.equal(await emptyRoster.remoteExportList(), null);
  assert.equal(await emptyRoster.compositionInventory(), "inventory");
  disposeEmpty();
});

test("nested installs compose and out-of-order disposal splices cleanly", async () => {
  configureMessagesLocale("en");
  const registry = new FakeRegistry();
  const disposeOuter = installPresetMeta(registry);
  const disposeInner = installPresetMeta(registry);
  try {
    assert.equal((await registry.list()).find((row) => row.id === "wsl")?.name, "WSL environment (legacy)");
  } finally {
    disposeOuter();
    disposeOuter();
  }
  assert.equal((await registry.list()).find((row) => row.id === "wsl")?.name, "WSL environment (legacy)", "the remaining wrapper still works after the older one is disposed");
  disposeInner();
  assert.equal((await registry.list()).find((row) => row.id === "wsl")?.name, WSL_ZH_NAME);
});

test("a non-writable registry keeps its methods and the disposal is silent", async () => {
  const registry = { async list() { return [{ id: "wsl", name: WSL_ZH_NAME }]; } };
  const dispose = installPresetMeta(registry);
  Object.defineProperty(registry, "list", { value: registry.list, writable: false, configurable: true });
  assert.equal((await registry.list())[0]?.name, "WSL environment (legacy)");
  dispose();
  assert.equal((await registry.list())[0]?.name, "WSL environment (legacy)", "the caught non-writable restore leaves the wrapper in place");
});

test("apply follows the settings locale and asks the client to re-read the roster", async () => {
  resetMessagesLocaleForTests();
  configureMessagesLocale("zh");
  const registry = new FakeRegistry();
  /** @type {Array<{ preference: string }>} */
  const settings = [{ preference: "zh" }];
  /** @type {Map<string, Array<(namespace?: unknown) => void>>} */
  const listeners = new Map();
  /** @type {Array<unknown[]>} */
  const emitted = [];
  /** @type {Array<() => void>} */
  const effectCleanups = [];
  const settingsScope = {
    settings: { describe: () => [{ ns: "locale", value: settings[0] }] },
    on: (/** @type {string} */ event, /** @type {(namespace?: unknown) => void} */ listener) => {
      const bucket = listeners.get(event) ?? [];
      bucket.push(listener);
      listeners.set(event, bucket);
      return () => {};
    },
  };
  /** @type {any} */
  const ctx = {
    agentPresets: registry,
    effect: (/** @type {() => void} */ fn) => { const cleanup = /** @type {any} */ (fn()); if (typeof cleanup === "function") effectCleanups.push(cleanup); },
    inject: (/** @type {string[]} */ names, /** @type {(scope: any) => void} */ callback) => { if (names.includes("settings")) callback(settingsScope); },
    emit: /** @type {(event: string, ...args: unknown[]) => boolean} */ ((event, ...args) => { emitted.push([event, ...args]); return true; }),
  };
  apply(ctx);
  try {
    assert.equal(messagesLocale(), "zh", "the settings preference resolved to Chinese");
    assert.equal((await registry.list()).find((row) => row.id === "wsl")?.name, WSL_ZH_NAME);
    settings[0] = { preference: "en" };
    for (const listener of listeners.get("settings/document-updated") ?? []) listener("locale");
    await tick();
    assert.equal(messagesLocale(), "en");
    assert.equal(emitted.length, 1, "one roster refresh is requested after the locale switch");
    assert.equal(emitted[0]?.[0], "settings/document-updated");
    assert.equal(emitted[0]?.[1], "agent-preset-registry");
    assert.equal(typeof emitted[0]?.[2], "number");
    assert.equal((await registry.list()).find((row) => row.id === "wsl")?.name, "WSL environment (legacy)");
    for (const listener of listeners.get("settings/document-updated") ?? []) listener("unrelated");
    await tick();
    assert.equal(emitted.length, 1, "another namespace does not trigger a preset refresh");
    for (const listener of listeners.get("settings/document-updated") ?? []) listener("locale");
    for (const listener of listeners.get("settings/document-updated") ?? []) listener("locale");
    await tick();
    assert.equal(emitted.length, 2, "locale updates in one tick coalesce into one refresh");
  } finally {
    for (const cleanup of effectCleanups.splice(0)) cleanup();
  }
  assert.equal((await registry.list()).find((row) => row.id === "wsl")?.name, WSL_ZH_NAME, "disposing the row removes its wrappers");
  configureMessagesLocale("en");
});

test("apply tolerates missing services, scopes without events, and emit failures", async () => {
  configureMessagesLocale("zh");
  const noInject = { agentPresets: new FakeRegistry(), effect: (/** @type {() => void} */ fn) => { fn(); } };
  apply(/** @type {any} */ (noInject));
  assert.equal((await noInject.agentPresets.list()).find((row) => row.id === "wsl")?.name, WSL_ZH_NAME);

  const bareScope = { settings: undefined };
  let cleanup = () => {};
  const bareCtx = {
    agentPresets: new FakeRegistry(),
    effect: (/** @type {() => any} */ fn) => { cleanup = fn(); },
    inject: (/** @type {string[]} */ names, /** @type {(scope: any) => void} */ callback) => { if (names.includes("settings")) callback(bareScope); },
  };
  apply(/** @type {any} */ (bareCtx));

  /** @type {Array<(namespace?: unknown) => void>} */
  const listeners = [];
  const throwingCtx = {
    agentPresets: new FakeRegistry(),
    effect: (/** @type {() => any} */ fn) => { cleanup = fn(); },
    inject: (/** @type {string[]} */ names, /** @type {(scope: any) => void} */ callback) => {
      if (names.includes("settings")) callback({
        settings: { describe: () => [{ ns: "locale", value: { preference: "zh" } }] },
        on: (/** @type {string} */ _event, /** @type {(namespace?: unknown) => void} */ listener) => { listeners.push(listener); return () => {}; },
      });
    },
    emit: () => { throw new Error("emit refused"); },
  };
  apply(/** @type {any} */ (throwingCtx));
  try {
    for (const listener of listeners) listener("locale");
    await tick();
    assert.equal(typeof cleanup, "function");
  } finally {
    cleanup();
  }
});

test("the roster refresh waits for the deferred locale read regardless of listener order", async () => {
  resetMessagesLocaleForTests();
  configureMessagesLocale("zh");
  const registry = new FakeRegistry();
  /** @type {Array<{ preference: string }>} */
  const settings = [{ preference: "zh" }];
  /** @type {Array<(namespace?: unknown) => void>} */
  const listeners = [];
  /** @type {Array<{ at: string, locale: string }>} */
  const emitted = [];
  /** @type {Array<() => void>} */
  const effectCleanups = [];
  /** @type {Array<(scope: any) => void>} */
  const injectCallbacks = [];
  let removedListeners = 0;
  const settingsScope = {
    settings: { describe: () => [{ ns: "locale", value: settings[0] }] },
    on: (/** @type {string} */ _event, /** @type {(namespace?: unknown) => void} */ listener) => {
      listeners.push(listener);
      return () => {
        removedListeners += 1;
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
  };
  /** @type {any} */
  const ctx = {
    agentPresets: registry,
    effect: (/** @type {() => void} */ fn) => { const cleanup = /** @type {any} */ (fn()); if (typeof cleanup === "function") effectCleanups.push(cleanup); },
    inject: (/** @type {string[]} */ names, /** @type {(scope: any) => void} */ callback) => {
      if (names.includes("settings")) injectCallbacks.push(callback);
    },
    emit: /** @type {(event: string, ...args: unknown[]) => boolean} */ ((event, ...args) => {
      emitted.push({ at: String(args[0]), locale: messagesLocale() });
      return true;
    }),
  };
  apply(ctx);
  try {
    // Register this row's listener before messages.ts's listener: the race
    // is that the roster refresh microtask was queued first and ran before
    // the locale read microtask, so clients re-read the old language.
    for (const callback of [...injectCallbacks].reverse()) callback(settingsScope);
    assert.equal(listeners.length, 2, "both the row and messages locale listeners are installed");
    settings[0] = { preference: "en" };
    for (const listener of [...listeners]) listener("locale");
    await tick();
    assert.equal(messagesLocale(), "en");
    assert.equal(emitted.length, 1, "one coalesced roster refresh");
    assert.equal(emitted[0]?.at, "agent-preset-registry");
    assert.equal(emitted[0]?.locale, "en", "the refresh is emitted only after the locale read settled");
    assert.equal(listeners.length, 2);
  } finally {
    for (const cleanup of effectCleanups.splice(0)) cleanup();
  }
  assert.equal(removedListeners, 1, "disposing the row removes its own settings listener");
  assert.equal(listeners.length, 1, "the sibling messages listener is not ours to remove");
  configureMessagesLocale("en");
});

test("a pending roster refresh is dropped on unmount", async () => {
  resetMessagesLocaleForTests();
  configureMessagesLocale("zh");
  const registry = new FakeRegistry();
  /** @type {Array<{ preference: string }>} */
  const settings = [{ preference: "zh" }];
  /** @type {Array<(namespace?: unknown) => void>} */
  const listeners = [];
  let emitted = 0;
  /** @type {Array<() => void>} */
  const effectCleanups = [];
  const settingsScope = {
    settings: { describe: () => [{ ns: "locale", value: settings[0] }] },
    on: (/** @type {string} */ _event, /** @type {(namespace?: unknown) => void} */ listener) => {
      listeners.push(listener);
      return () => {};
    },
  };
  /** @type {any} */
  const ctx = {
    agentPresets: registry,
    effect: (/** @type {() => void} */ fn) => { const cleanup = /** @type {any} */ (fn()); if (typeof cleanup === "function") effectCleanups.push(cleanup); },
    inject: (/** @type {string[]} */ names, /** @type {(scope: any) => void} */ callback) => {
      if (names.includes("settings")) callback(settingsScope);
    },
    emit: () => { emitted += 1; return true; },
  };
  apply(ctx);
  try {
    settings[0] = { preference: "en" };
    for (const listener of listeners) listener("locale");
    for (const cleanup of effectCleanups.splice(0)) cleanup();
    await tick();
    assert.equal(emitted, 0, "an unmounted row emits no roster refresh");
    assert.equal(messagesLocale(), "en", "the sibling locale read still updates the language");
  } finally {
    configureMessagesLocale("en");
  }
});

test("remoteExportList localizes unavailable entries and remoteLabel localizes synchronously", async () => {
  configureMessagesLocale("en");
  const registry = {
    async remoteExportList() {
      return {
        presets: [{ id: "wsl", name: WSL_ZH_NAME, description: "desc" }],
        unavailable: {
          wsl: { id: "wsl", name: WSL_ZH_NAME, reason: "broken" },
          other: { id: "other", name: "Keep me" },
        },
      };
    },
    remoteLabel(/** @type {string} */ id) {
      return id === "wsl" ? { id: "wsl", name: WSL_ZH_NAME } : { id, name: "Custom" };
    },
  };
  const dispose = installPresetMeta(registry);
  try {
    const roster = await registry.remoteExportList();
    assert.equal(roster.presets[0]?.name, "WSL environment (legacy)");
    assert.equal(roster.unavailable.wsl.name, "WSL environment (legacy)");
    assert.equal(roster.unavailable.other.name, "Keep me");
    const syncResult = registry.remoteLabel("wsl");
    assert.equal(syncResult.name, "WSL environment (legacy)", "remoteLabel returns localized object synchronously");
    assert.equal(registry.remoteLabel("custom").name, "Custom");
  } finally {
    dispose();
  }
  assert.equal(registry.remoteLabel("wsl").name, WSL_ZH_NAME, "disposal restores sync remoteLabel");
});
