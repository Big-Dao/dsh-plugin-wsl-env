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
/**
 * Unwrap a Cordis `createTraceable` proxy to the underlying service instance.
 * On the proxy, reading a method returns a fresh shadow-method Proxy every
 * time, so identity comparisons never match; the `cordis.original` symbol is a
 * global `Symbol.for` key shared across module versions.
 *
 * @param service - the service, possibly wrapped in one or more Cordis proxies.
 * @returns the raw service object.
 */
export declare function unwrapCordisTarget(service: object): object;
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
export declare function installFacadeMethodStacked(facade: object, method: string, run: (this: unknown, next: StackMethod, args: unknown[]) => unknown, onStackChange?: (remaining: number) => void, stackSymbol?: symbol): (() => void) | undefined;
