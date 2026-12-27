/**
 * HMR-safe stacked wrapping for one method on a host facade.
 *
 * Several plugin rows need to intercept the same host-service method (the
 * session controller's `createSession`, `resolveAgent`, `resolveObservedAgent`
 * and `presetForObservation`). Loading a replacement row under out-of-order
 * HMR must not leave the outgoing closure in the chain, must keep the live
 * wrapper's identity stable, and must restore the prototype (or the original
 * own method) once the last entry is gone.
 *
 * The stack lives on the unwrapped facade under a `Symbol.for` key, so every
 * module instance in the process shares it. Each wrapper resolves its inner
 * delegate dynamically from the stack: disposing an older entry drops its
 * closure from the chain immediately while keeping the newer entry installed.
 *
 * This is a TypeScript source built to `lib/facade-method-stack.js`; edit THIS
 * file and run `pnpm run build`.
 *
 * @module dsh-plugin-wsl-env/facade-method-stack
 */

/** A method in the shape wrapped by the shared facade stack. */
export type StackMethod = (this: unknown, ...args: unknown[]) => unknown;

/** One live wrapper entry in a facade method's install stack. */
interface SeamStackEntry {
  readonly wrapped: StackMethod;
}

/** The shared install stack for one facade method. */
interface SeamMethodStack {
  readonly original: StackMethod;
  readonly wasOwn: boolean;
  readonly entries: SeamStackEntry[];
}

const CORDIS_ORIGINAL_SYMBOL = Symbol.for("cordis.original");
/**
 * The string predates the extraction of this module from `auto-preset`: keep
 * it stable so a newer module instance still shares the stack with an outgoing
 * auto-preset row during HMR (see issue #172).
 */
const FACADE_METHOD_STACKS_SYMBOL = Symbol.for("dsh-plugin-wsl-env/autoPresetWrapStacks");

/**
 * Unwrap a Cordis `createTraceable` proxy to the underlying service instance.
 * On the proxy, reading a method returns a fresh shadow-method Proxy every
 * time, so identity comparisons never match; the `cordis.original` symbol is a
 * global `Symbol.for` key shared across module versions.
 *
 * @param service - the service, possibly wrapped in one or more Cordis proxies.
 * @returns the raw service object.
 */
export function unwrapCordisTarget(service: object): object {
  let current = service;
  for (let depth = 0; depth < 16; depth += 1) {
    const next = (current as Record<symbol, unknown>)[CORDIS_ORIGINAL_SYMBOL];
    if ((typeof next !== "object" && typeof next !== "function") || next === null || next === current) break;
    current = next;
  }
  return current;
}

/**
 * Push a wrapper onto a method's stack stored on the unwrapped facade under a
 * `Symbol.for` key, so HMR module instances share one stack. Wrappers resolve
 * their inner delegate dynamically from the stack: removing an older entry
 * drops its closure from the chain immediately while keeping the newer entry
 * installed (and keeping its identity), and removing the last entry restores
 * the prototype or the original own method.
 *
 * @param facade - the facade service whose method is wrapped.
 * @param method - the method name to wrap.
 * @param run - the wrapper body; receives the next layer and the arguments.
 * @param onStackChange - optional callback invoked with the remaining entry
 *   count when the stack changes (installation and disposal).
 * @param stackSymbol - optional `Symbol.for` slot key so callers keep their
 *   existing HMR stack identity.
 * @returns an idempotent disposer removing only this entry, or undefined when
 *   the method cannot be installed.
 */
export function installFacadeMethodStacked(
  facade: object,
  method: string,
  run: (this: unknown, next: StackMethod, args: unknown[]) => unknown,
  onStackChange?: (remaining: number) => void,
  stackSymbol: symbol = FACADE_METHOD_STACKS_SYMBOL,
): (() => void) | undefined {
  const owner = unwrapCordisTarget(facade);
  const symbolBag = owner as Record<symbol, unknown>;
  const bag = owner as Record<string, unknown>;
  let stacks: Map<string, SeamMethodStack>;
  try {
    const existing = symbolBag[stackSymbol];
    if (existing instanceof Map) {
      stacks = existing as Map<string, SeamMethodStack>;
    } else {
      stacks = new Map<string, SeamMethodStack>();
      Object.defineProperty(owner, stackSymbol, {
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
        try { delete symbolBag[stackSymbol]; } catch { /* ignore */ }
      }
      return undefined;
    }
    stack = { original: current as StackMethod, wasOwn: Object.hasOwn(owner, method), entries: [] };
    stacks.set(method, stack);
    createdStack = true;
  }
  const activeStack = stack;
  const entry: SeamStackEntry = {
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
      try { delete symbolBag[stackSymbol]; } catch { /* ignore */ }
    }
    return undefined;
  }

  onStackChange?.(activeStack.entries.length);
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
      if (activeStack.entries.length === 0) stacks.delete(method);
    }
    if (stacks.size === 0) {
      try { delete symbolBag[stackSymbol]; } catch { /* ignore */ }
    }
    onStackChange?.(activeStack.entries.length);
  };
}
