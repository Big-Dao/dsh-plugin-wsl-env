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

/** One live wrapper in a method's install stack. */
interface WrapRecord {
  /** The wrapper beneath this one; repointed by an out-of-order disposal. */
  original: ReadMethod;
  /** This wrapper, for matching the current property value on disposal. */
  wrapped: ReadMethod;
  /** Whether the method was already an own property before this wrapper was installed. */
  wasOwn: boolean;
}

/** One install stack per `(service, method)`; shared with a replacement row during hot reload. */
const wrapperStacks = new WeakMap<object, Map<string, WrapRecord[]>>();

/**
 * Wrap one registry read method so its resolved value is transformed.
 * @param service - the registry service instance.
 * @param method - the method name to wrap.
 * @param transform - value transformation applied after the original resolves.
 * @returns a disposer that removes this wrapper from the chain.
 */
function wrapRead(service: Record<string, unknown>, method: string, transform: (value: unknown) => unknown): () => void {
  const current = service[method];
  if (typeof current !== "function") return () => {};
  const wasOwn = Object.hasOwn(service, method);
  const record: { -readonly [K in keyof WrapRecord]: WrapRecord[K] } = {
    original: current as ReadMethod,
    wrapped: () => undefined,
    wasOwn,
  };
  const wrapped = async function wrappedRead(this: unknown, ...args: unknown[]): Promise<unknown> {
    return transform(await record.original.apply(this, args));
  };
  record.wrapped = wrapped;

  const stacks = wrapperStacks.get(service) ?? new Map<string, WrapRecord[]>();
  const stack = stacks.get(method) ?? [];
  try {
    service[method] = wrapped;
  } catch {
    // A frozen registry stays functional; the labels simply remain as declared.
    return () => {};
  }
  stack.push(record);
  stacks.set(method, stack);
  wrapperStacks.set(service, stacks);

  return () => {
    const liveStacks = wrapperStacks.get(service);
    const liveStack = liveStacks?.get(method);
    const index = liveStack?.indexOf(record) ?? -1;
    if (liveStacks === undefined || liveStack === undefined || index < 0) return;
    try {
      if (service[method] === wrapped) {
        // LIFO: restore exactly the wrapper beneath this one, or the true original.
        if (record.wasOwn) service[method] = record.original;
        else delete service[method];
      } else {
        // Out-of-order teardown: splice this wrapper out so its successor calls
        // the wrapper beneath instead of the disposed closure's dead record.
        const next = liveStack[index + 1];
        if (next !== undefined && next.original === wrapped) {
          next.original = record.original;
          next.wasOwn = record.wasOwn;
        }
      }
    } catch {
      // A registry mutated to be non-writable keeps whatever wrapper is installed.
    }
    liveStack.splice(index, 1);
    if (liveStack.length === 0) liveStacks.delete(method);
    if (liveStacks.size === 0) wrapperStacks.delete(service);
  };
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
  let refreshQueued = false;
  const service = (ctx as PresetMetaContext).agentPresets;
  const removeWrappers = service !== null && typeof service === "object" ? installPresetMeta(service) : () => {};
  ctx.effect(() => () => {
    active = false;
    removeWrappers();
  });

  // Queue one roster refresh after a locale change. The client already watches
  // this event for `agent-preset-registry`, so its stores re-read the roster
  // and the wrapped metadata arrives in the newly active language.
  const queueRosterRefresh = (): void => {
    if (refreshQueued) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      if (!active) return;
      try {
        const emitter = ctx as unknown as { emit?: (event: string, ...args: unknown[]) => unknown };
        emitter.emit?.("settings/document-updated", "agent-preset-registry", Date.now());
      } catch {
        // Presentation only: the next roster read still uses the new locale.
      }
    });
  };

  if (typeof ctx.inject !== "function") return;
  ctx.inject(["settings"], (scope) => {
    const view = scope as unknown as SettingsScope;
    if (typeof view.on !== "function") return;
    view.on("settings/document-updated", (namespace?: unknown) => {
      if (namespace !== undefined && namespace !== "locale") return;
      queueRosterRefresh();
    });
  });
}
