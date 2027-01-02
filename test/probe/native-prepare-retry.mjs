/**
 * Bounded retry wrapper for ensureNativeBackend in native-session probes.
 * ensureNativeBackend deliberately leaves transient copy failures uncached
 * so the next call retries fresh; the probe retries inline rather than
 * failing the whole closed-app suite on one transient wsl.exe pipe hiccup.
 * @param {() => Promise<unknown>} ensureFn - one ensureNativeBackend attempt.
 * @param {number} [attempts] - max attempts (default 3).
 * @param {number} [delayMs] - pause between failed attempts (default 500ms).
 * @returns {Promise<{ prepared: unknown, attempts: number }>} outcome and attempt count.
 */
export async function prepareNativeWithRetry(ensureFn, attempts = 3, delayMs = 500) {
  const max = Number.isInteger(attempts) && attempts > 0 ? attempts : 1;
  for (let i = 1; i <= max; i += 1) {
    const prepared = await ensureFn();
    if (prepared !== undefined && prepared !== null) return { prepared, attempts: i };
    if (i < max && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return { prepared: undefined, attempts: max };
}
