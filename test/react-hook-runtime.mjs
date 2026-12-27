/**
 * Shared minimal React hooks runtime for Node-based client component tests.
 * Supports `useState`, `useEffect`, `useRef`, and `useMemo`, exposes hooks both
 * directly and under `.api`, tracks setter calls and real state transitions,
 * and suppresses `onChange` notifications after `unmount()`.
 */

/**
 * @typedef {{
 *   value?: unknown,
 *   deps?: readonly unknown[],
 *   cleanup?: () => void,
 *   current?: unknown,
 *   memoDeps?: readonly unknown[],
 *   memoValue?: unknown,
 * }} HookSlot
 */

/**
 * @typedef {{
 *   useState: <T>(initial: T | (() => T)) => [T, (next: T | ((previous: T) => T)) => void],
 *   useEffect: (effect: () => unknown, deps?: readonly unknown[]) => void,
 *   useRef: <T>(initial: T) => { current: T },
 *   useMemo: <T>(factory: () => T, deps: readonly unknown[]) => T,
 * }} HookApi
 */

/**
 * Compare a hook's dependency list the way React does (`Object.is` per element).
 * @param {readonly unknown[] | undefined} previous - previous dependency array.
 * @param {readonly unknown[]} next - current dependency array.
 * @returns {boolean} whether the two lists match.
 */
export const sameDeps = (previous, next) => Array.isArray(previous) && previous.length === next.length
  && previous.every((value, index) => Object.is(value, next[index]));

/**
 * Create a minimal hooks runtime instance for driving a single component.
 * @param {() => void} onChange - called when a state slot transitions while mounted.
 */
export const createHookRuntime = (onChange) => {
  /** @type {HookSlot[]} */
  const slots = [];
  /** @type {Array<{ index: number, run: () => unknown, cleanup?: () => void }>} */
  let pending = [];
  let cursor = 0;
  let calls = 0;
  let changes = 0;
  let unmounted = false;

  /**
   * @template T
   * @param {T | (() => T)} initial
   * @returns {[T, (next: T | ((previous: T) => T)) => void]}
   */
  function useState(initial) {
    const index = cursor;
    cursor += 1;
    let slot = slots[index];
    if (slot === undefined) {
      slot = {};
      slots[index] = slot;
    }
    if (!("value" in slot)) {
      slot.value = typeof initial === "function" ? /** @type {() => T} */ (initial)() : initial;
    }
    const currentSlot = slot;
    /** @param {T | ((previous: T) => T)} next */
    const update = (next) => {
      calls += 1;
      const value = typeof next === "function"
        ? /** @type {(previous: T) => T} */ (next)(/** @type {T} */ (currentSlot.value))
        : next;
      if (Object.is(value, currentSlot.value)) return;
      currentSlot.value = value;
      changes += 1;
      if (!unmounted) onChange();
    };
    return [/** @type {T} */ (currentSlot.value), update];
  }

  /**
   * @param {() => unknown} run
   * @param {readonly unknown[]} [deps]
   */
  function useEffect(run, deps) {
    const index = cursor;
    cursor += 1;
    const previous = slots[index];
    const changed = previous === undefined || deps === undefined || !sameDeps(previous.deps, deps);
    if (!changed) return;
    pending.push({
      index,
      run,
      ...(previous?.cleanup === undefined ? {} : { cleanup: previous.cleanup }),
    });
    slots[index] = { ...(previous ?? {}), deps };
  }

  /**
   * @template T
   * @param {T} initial
   * @returns {{ current: T }}
   */
  function useRef(initial) {
    const index = cursor;
    cursor += 1;
    let slot = slots[index];
    if (slot === undefined) {
      slot = {};
      slots[index] = slot;
    }
    if (!("current" in slot)) slot.current = initial;
    return /** @type {{ current: T }} */ (slot);
  }

  /**
   * @template T
   * @param {() => T} factory
   * @param {readonly unknown[]} deps
   * @returns {T}
   */
  function useMemo(factory, deps) {
    const index = cursor;
    cursor += 1;
    const previous = slots[index];
    if (previous !== undefined && Array.isArray(previous.memoDeps) && sameDeps(previous.memoDeps, deps)) {
      return /** @type {T} */ (previous.memoValue);
    }
    const value = factory();
    slots[index] = { ...(previous ?? {}), memoDeps: deps, memoValue: value };
    return value;
  }

  /** @type {HookApi} */
  const api = { useState, useEffect, useRef, useMemo };
  return {
    api,
    useState,
    useEffect,
    useRef,
    useMemo,
    begin() {
      cursor = 0;
      pending = [];
    },
    commit() {
      const queued = pending;
      pending = [];
      for (const effect of queued) {
        if (typeof effect.cleanup === "function") effect.cleanup();
        const cleanup = effect.run();
        const slot = slots[effect.index];
        if (slot !== undefined) {
          slot.cleanup = typeof cleanup === "function" ? /** @type {() => void} */ (cleanup) : undefined;
        }
      }
    },
    unmount() {
      unmounted = true;
      for (const slot of slots) {
        if (typeof slot.cleanup === "function") slot.cleanup();
      }
    },
    get setStateCalls() {
      return calls;
    },
    stateChanges() {
      return changes;
    },
  };
};
