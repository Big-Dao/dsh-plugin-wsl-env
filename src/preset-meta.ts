/**
 * Localize the shipped display metadata of the WSL agent presets (#160).
 *
 * The preset registry intentionally never translates user-authored metadata:
 * the `name` and `description` a preset declaration carries are returned
 * verbatim. The WSL presets are declared in `cordis.patch.yml` with Chinese
 * copy, so an English-locale Harness showed that Chinese name in the mode
 * selector and the session header. The registry compares only its own built-in
 * ids against its dictionaries, and `wsl` is not one of them.
 *
 * This row keeps the declaration as the single source of truth and wraps the
 * registry's read methods: a shipped Chinese name/description is presented in
 * English when the app language is not Chinese. Metadata that does not equal
 * the shipped copy belongs to the operator and is returned untouched, and the
 * Chinese UI keeps the declaration's own text. Only a preset row, roster,
 * document or inventory that the registry actually returns is copied; every
 * other value passes through by reference.
 *
 * The row follows the app locale the same way the rest of the plugin does
 * (`installMessagesLocale`): it reads the `locale` settings entry via the
 * optional `settings` injection and re-reads on its
 * `settings/document-updated`. A language switch emits the existing
 * `settings/document-updated` notification for the preset registry namespace,
 * which makes the client re-read the roster and update its labels live.
 *
 * This is a TypeScript source built to `lib/preset-meta.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/preset-meta
 */

import { readFileSync } from "node:fs";
import type { Context } from "@deepseek-ai/cordis";
import { parseDocument } from "yaml";
import { installMessagesLocale, messagesLocale } from "./messages.js";

export const name = "wsl-preset-meta";

export const inject = ["agentPresets"];

type MessagesLocale = ReturnType<typeof messagesLocale>;

/** The English presentation of one shipped preset's display metadata. */
interface EnglishPresetCopy {
  readonly enName: string;
  readonly enDescription: string;
}

/** English copy keyed by the preset id declared in `cordis.patch.yml`. */
const ENGLISH_PRESET_COPY: Readonly<Record<string, EnglishPresetCopy>> = {
  wsl: {
    enName: "Standard mode (WSL)",
    enDescription: "Open the project workspace in a WSL Linux instance: command execution, shell scripts, and file access all run inside Linux, for the full Linux shell toolchain; confined commands are isolated by bubblewrap.",
  },
  "wsl-exec-host": {
    enName: "Standard mode (WSL execution host · experimental)",
    enDescription: "Run bound file tools and bash through the WSL execution host; the Layer A shell and file providers are not loaded.",
  },
};

/** The shipped Chinese copy for one preset, read from the bundle declaration. */
interface ShippedPresetCopy {
  readonly id: string;
  readonly zhName?: string;
  readonly zhDescription?: string;
  readonly enName: string;
  readonly enDescription: string;
}

/** Merged shipped + English copy per preset id; undefined until the bundle declaration is read. */
let shippedCopies: Map<string, ShippedPresetCopy> | undefined;

/**
 * Read the shipped `preset-wsl` and `preset-wsl-exec-host` metadata from this
 * package's own bundle patch, so the matching Chinese copy never drifts from
 * the declaration (including a rename of the experimental preset).
 * @returns the merged copy table, empty when the bundle file cannot be read.
 */
function shippedCopyTable(): Map<string, ShippedPresetCopy> {
  if (shippedCopies !== undefined) return shippedCopies;
  const table = new Map<string, ShippedPresetCopy>();
  shippedCopies = table;
  try {
    const source = readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");
    const document = parseDocument(source, {
      customTags: [{ tag: "tag:yaml.org,2002:js", resolve: (value: string) => value }],
    });
    if (document.errors.length > 0) return table;
    const pending: Array<{ id: string, name?: string, description?: string }> = [];
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if (node === null || typeof node !== "object") return;
      const record = node as Record<string, unknown>;
      if (record.id === "preset-wsl" || record.id === "preset-wsl-exec-host") {
        const config = record.config;
        if (config !== null && typeof config === "object") {
          const declared = config as Record<string, unknown>;
          if (typeof declared.id === "string") {
            pending.push({
              id: declared.id,
              ...(typeof declared.name === "string" ? { name: declared.name } : {}),
              ...(typeof declared.description === "string" ? { description: declared.description } : {}),
            });
          }
        }
      }
      for (const value of Object.values(record)) visit(value);
    };
    visit(document.toJS());
    for (const row of pending) {
      const english = ENGLISH_PRESET_COPY[row.id];
      if (english === undefined) continue;
      table.set(row.id, {
        id: row.id,
        ...(row.name === undefined ? {} : { zhName: row.name }),
        ...(row.description === undefined ? {} : { zhDescription: row.description }),
        ...english,
      });
    }
  } catch {
    // A bundle without readable metadata still runs; the registry's own copy is shown.
  }
  return table;
}

/**
 * The English copy for one shipped id, when the bundle declares it.
 * @param id - the preset id.
 * @returns the copy table entry, or undefined.
 */
function copyFor(id: string): ShippedPresetCopy | undefined {
  return shippedCopyTable().get(id);
}

/**
 * Whether a returned field still carries the shipped Chinese copy.
 * @param value - the field value.
 * @param shipped - the shipped primary value and any historical aliases.
 * @returns true when the operator has not customized the field.
 */
function isShipped(value: unknown, shipped: string | undefined): boolean {
  return shipped !== undefined && value === shipped;
}

/**
 * Localize one metadata object whose preset id is known.
 * @param value - the object carrying `name` and/or `description`.
 * @param id - the preset id it belongs to.
 * @param locale - the active plugin locale.
 * @returns the localized copy, the original value when unchanged, or the value as-is when not an object.
 */
function localizeObject<T>(value: T, id: unknown, locale: MessagesLocale): T {
  if (locale === "zh" || value === null || typeof value !== "object" || typeof id !== "string") return value;
  const copy = copyFor(id);
  if (copy === undefined) return value;
  const record = value as unknown as Record<string, unknown>;
  const next: Record<string, unknown> = { ...record };
  let changed = false;
  if (isShipped(record.name, copy.zhName)) {
    next.name = copy.enName;
    changed = true;
  }
  if (isShipped(record.description, copy.zhDescription)) {
    next.description = copy.enDescription;
    changed = true;
  }
  return changed ? (next as T) : value;
}

/**
 * Localize one preset roster row (`id`, `name?`, `description?`).
 * @param row - a registry roster/listing row.
 * @param locale - the active plugin locale; defaults to the module's current locale.
 * @returns a localized shallow copy, or the original row when nothing changed.
 */
export function localizePresetRow<T>(row: T, locale: MessagesLocale = messagesLocale()): T {
  if (row === null || typeof row !== "object") return row;
  return localizeObject(row, (row as { id?: unknown }).id, locale);
}

/**
 * Localize one preset document (`agentPreset`, `name?`, `description?`).
 * @param document - the value returned by the registry's document read.
 * @param locale - the active plugin locale; defaults to the module's current locale.
 * @returns a localized shallow copy, or the original value when nothing changed.
 */
export function localizePresetDocument<T>(document: T, locale: MessagesLocale = messagesLocale()): T {
  if (document === null || typeof document !== "object") return document;
  return localizeObject(document, (document as { agentPreset?: unknown }).agentPreset, locale);
}

/** A method in the shape the registry exposes to its readers. */
type ReadMethod = (this: unknown, ...args: unknown[]) => unknown;

/** One entry in a method's shared wrapper stack. */
interface WrapEntry {
  readonly wrapped: ReadMethod;
}

/** The wrapper stack for one method, stored directly on the unwrapped service. */
interface MethodStack {
  readonly original: ReadMethod;
  readonly wasOwn: boolean;
  readonly entries: WrapEntry[];
}

const CORDIS_ORIGINAL_SYMBOL = Symbol.for("cordis.original");
const PRESET_META_STACKS_SYMBOL = Symbol.for("dsh-plugin-wsl-env/presetMetaWrapStacks");

/**
 * Unwrap Cordis `createTraceable` proxies (every `service[method]` read on the
 * proxy returns a fresh shadow-method proxy, so methods must be installed and
 * restored on the raw target). `cordis.original` is a `Symbol.for` key read from
 * `@deepseek-ai/cordis` 4.x without a runtime peer import.
 */
function unwrapCordisTarget(service: object): object {
  let current = service;
  for (let depth = 0; depth < 16; depth += 1) {
    const next = (current as Record<symbol, unknown>)[CORDIS_ORIGINAL_SYMBOL];
    if ((typeof next !== "object" && typeof next !== "function") || next === null || next === current) break;
    current = next;
  }
  return current;
}

/**
 * Push a wrapper onto the method's stack stored under a `Symbol.for` key on the
 * unwrapped target. Stacks live on the service itself (not a module WeakMap), so
 * replacements loaded by HMR share one chain and one restore path across module
 * instances. Each wrapper resolves its inner delegate dynamically from the
 * stack, so disposing an older entry removes its closure from the chain without
 * disturbing newer entries or their disposers.
 *
 * @returns an idempotent disposer removing only this wrapper, or undefined when
 * the method cannot be wrapped.
 */
function installStackedMethod(
  service: object,
  method: string,
  run: (this: unknown, next: ReadMethod, args: unknown[]) => unknown,
): (() => void) | undefined {
  const owner = unwrapCordisTarget(service);
  const symbolBag = owner as Record<symbol, unknown>;
  const bag = owner as Record<string, unknown>;
  let stacks: Map<string, MethodStack>;
  try {
    const existing = symbolBag[PRESET_META_STACKS_SYMBOL];
    if (existing instanceof Map) {
      stacks = existing as Map<string, MethodStack>;
    } else {
      stacks = new Map<string, MethodStack>();
      Object.defineProperty(owner, PRESET_META_STACKS_SYMBOL, {
        value: stacks,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
  } catch {
    return undefined;
  }

  let stack = stacks.get(method);
  let createdStack = false;
  if (stack === undefined) {
    const current = bag[method];
    if (typeof current !== "function") {
      if (stacks.size === 0) {
        try { delete symbolBag[PRESET_META_STACKS_SYMBOL]; } catch { /* ignore */ }
      }
      return undefined;
    }
    stack = { original: current as ReadMethod, wasOwn: Object.hasOwn(owner, method), entries: [] };
    stacks.set(method, stack);
    createdStack = true;
  }
  const activeStack = stack;
  const entry: WrapEntry = {
    wrapped: function (this: unknown, ...args: unknown[]): unknown {
      const index = activeStack.entries.indexOf(entry);
      const below = index > 0 ? activeStack.entries[index - 1] : undefined;
      const next = below?.wrapped ?? activeStack.original;
      return run.call(this, next, args);
    },
  };

  try {
    activeStack.entries.push(entry);
    bag[method] = entry.wrapped;
  } catch {
    const index = activeStack.entries.indexOf(entry);
    if (index >= 0) activeStack.entries.splice(index, 1);
    if (activeStack.entries.length === 0 && createdStack) stacks.delete(method);
    if (stacks.size === 0) {
      try { delete symbolBag[PRESET_META_STACKS_SYMBOL]; } catch { /* ignore */ }
    }
    return undefined;
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const index = activeStack.entries.indexOf(entry);
    if (index < 0) return;
    activeStack.entries.splice(index, 1);
    try {
      if (activeStack.entries.length === 0) {
        if (activeStack.wasOwn) bag[method] = activeStack.original;
        else delete bag[method];
        stacks.delete(method);
      } else {
        const top = activeStack.entries[activeStack.entries.length - 1];
        if (top !== undefined) bag[method] = top.wrapped;
      }
    } catch {
      // A registry mutated to be non-writable keeps whatever wrapper is installed.
      if (activeStack.entries.length === 0) stacks.delete(method);
    }
    if (stacks.size === 0) {
      try { delete symbolBag[PRESET_META_STACKS_SYMBOL]; } catch { /* ignore */ }
    }
  };
}

/**
 * Wrap one registry read method so its resolved value is transformed.
 * @param service - the registry service instance.
 * @param method - the method name to wrap.
 * @param transform - value transformation applied after the original resolves.
 * @returns a disposer that removes this wrapper from the chain.
 */
function wrapRead(service: Record<string, unknown>, method: string, transform: (value: unknown) => unknown): () => void {
  const dispose = installStackedMethod(
    service,
    method,
    async function wrappedRead(this: unknown, next: ReadMethod, args: unknown[]): Promise<unknown> {
      return transform(await next.apply(this, args));
    },
  );
  return dispose ?? (() => {});
}

/**
 * Transform a registry listing/inventory array.
 * @param value - the resolved value.
 * @returns the localized array, or the value unchanged when not an array.
 */
function localizeList(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const locale = messagesLocale();
  return value.map((row) => localizePresetRow(row, locale));
}

/**
 * Transform the roster returned by the remote list endpoint.
 * @param value - the resolved `{ presets }` roster.
 * @returns the localized roster, or the value unchanged when it has no presets array.
 */
function localizeRoster(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.presets)) return value;
  return { ...record, presets: localizeList(record.presets) };
}

/**
 * Install the preset-metadata wrappers on one registry service.
 * @param service - the registry service instance.
 * @returns a disposer that removes every wrapper this call installed.
 */
export function installPresetMeta(service: object): () => void {
  if (service === null || typeof service !== "object") return () => {};
  const record = service as Record<string, unknown>;
  const disposers: Array<() => void> = [
    wrapRead(record, "list", localizeList),
    wrapRead(record, "remoteExportList", localizeRoster),
    wrapRead(record, "readDocument", (value) => localizePresetDocument(value)),
    wrapRead(record, "compositionInventory", localizeList),
  ];
  return () => {
    for (const dispose of disposers.splice(0)) dispose();
  };
}

/** The host context slice this row reads; the preset packages' declarations are not visible here. */
type PresetMetaContext = Context & {
  agentPresets?: unknown;
};

/** The optional settings scope this row listens on. */
type SettingsScope = {
  on?: (event: string, listener: (namespace?: unknown) => void) => unknown;
};

/**
 * Mount the preset display-metadata row.
 * @param ctx - the row's context.
 */
export function apply(ctx: Context): void {
  installMessagesLocale(ctx);
  let active = true;
  let refreshScheduled = false;
  let refreshRevision = 0;
  let emittedRevision = 0;
  let emitting = false;
  let removeSettingsListener: (() => void) | undefined;
  const service = (ctx as PresetMetaContext).agentPresets;
  const removeWrappers = service !== null && typeof service === "object" ? installPresetMeta(service) : () => {};
  ctx.effect(() => () => {
    active = false;
    removeWrappers();
    const removeListener = removeSettingsListener;
    removeSettingsListener = undefined;
    try { removeListener?.(); } catch { /* the row's scope is being torn down */ }
  });

  // Queue one roster refresh after a locale change. The client already watches
  // this event for `agent-preset-registry`, so its stores re-read the roster
  // and the wrapped metadata arrives in the newly active language.
  //
  // The locale read in `messages.ts` is itself deferred to a microtask. Waiting
  // one extra microtask puts this emit after every sibling listener's deferred
  // read regardless of registration order, so a client that re-reads the roster
  // on this event cannot observe the previous language. A revision guard
  // coalesces bursts: only the latest locale change emits, and a locale change
  // arriving while an emit is in flight schedules one follow-up refresh.
  const scheduleRefresh = (): void => {
    if (!active || refreshScheduled) return;
    refreshScheduled = true;
    queueMicrotask(() => {
      queueMicrotask(() => {
        refreshScheduled = false;
        if (!active || emitting || emittedRevision === refreshRevision) return;
        const revision = refreshRevision;
        emitting = true;
        try {
          const emitter = ctx as unknown as { emit?: (event: string, ...args: unknown[]) => unknown };
          emitter.emit?.("settings/document-updated", "agent-preset-registry", Date.now());
        } catch {
          // Presentation only: the next roster read still uses the new locale.
        } finally {
          emitting = false;
          emittedRevision = revision;
          if (active && emittedRevision !== refreshRevision) scheduleRefresh();
        }
      });
    });
  };
  const queueRosterRefresh = (): void => {
    refreshRevision += 1;
    scheduleRefresh();
  };

  if (typeof ctx.inject !== "function") return;
  ctx.inject(["settings"], (scope) => {
    if (!active) return;
    const view = scope as unknown as SettingsScope;
    if (typeof view.on !== "function") return;
    const removeListener = view.on("settings/document-updated", (namespace?: unknown) => {
      if (namespace !== undefined && namespace !== "locale") return;
      queueRosterRefresh();
    });
    if (typeof removeListener === "function") removeSettingsListener = () => { (removeListener as () => unknown)(); };
  });
}
