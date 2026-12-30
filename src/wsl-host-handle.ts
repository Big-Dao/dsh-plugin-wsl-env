/**
 * Resolve a request's WSL handle against the registered handles
 * case-insensitively — a registered name of any shape resolves; an
 * unregistered one must carry the `wsl-` prefix — and return the canonical
 * registered handle. WSL distribution names are
 * case-insensitive, so a UNC path written with a different case
 * (`\\wsl.localhost\ubuntu\...`) must find the canonical registered handle
 * (`wsl-Ubuntu`) instead of being rejected or skipped.
 *
 * @module dsh-plugin-wsl-env/wsl-host-handle
 */

/** Why a requested WSL handle could not be resolved to one registered handle. */
export type WslHostHandleFailureReason = "invalid" | "not-registered" | "ambiguous";

/** Result of resolving one requested handle against the registered handles. */
export type WslHostHandleResolution =
  | { readonly ok: true; readonly handle: string }
  | {
    readonly ok: false;
    readonly reason: WslHostHandleFailureReason;
    readonly message: string;
    readonly matches?: readonly string[];
  };

const WSL_HANDLE_RE = /^wsl-[A-Za-z0-9._-]+$/iu;

/**
 * Find the registered canonical handle for a requested WSL handle.
 *
 * Matching is case-insensitive on the whole handle. An exact spelling wins
 * even when another registered handle differs only by case; without an exact
 * match, exactly one case-insensitive match resolves to that canonical
 * spelling. More than one distinct case-insensitive match is reported as
 * ambiguous instead of arbitrarily choosing one.
 *
 * @param requested - the handle the caller sent (for example from a UNC distro).
 * @param registered - every handle the Host registry currently lists.
 * @returns the canonical handle or an explicit failure.
 */
export function resolveWslHostHandle(requested: string, registered: Iterable<unknown>): WslHostHandleResolution {
  const text = String(requested ?? "").trim();
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const entry of registered) {
    const handle = String(entry);
    if (seen.has(handle)) continue;
    seen.add(handle);
    candidates.push(handle);
  }
  // A registered name resolves whatever its shape: the plugin's own registry
  // vouches for a custom `handle:` that carries no `wsl-` prefix. The shape
  // check applies only to names nobody registered.
  const wanted = text.toLowerCase();
  const matches = candidates.filter((handle) => handle.toLowerCase() === wanted);
  if (matches.length === 0 && !WSL_HANDLE_RE.test(text)) {
    return { ok: false, reason: "invalid", message: `execution host ${JSON.stringify(text)} is not a WSL handle` };
  }
  const exact = matches.find((handle) => handle === text);
  if (exact !== undefined) return { ok: true, handle: exact };
  if (matches.length === 1) {
    const only = matches[0];
    if (only !== undefined) return { ok: true, handle: only };
  }
  if (matches.length > 1) {
    const sorted = [...matches].sort((a, b) => a.localeCompare(b));
    return {
      ok: false,
      reason: "ambiguous",
      message: `execution host ${JSON.stringify(text)} matches more than one registered handle: ${sorted.join(", ")}`,
      matches: sorted,
    };
  }
  return { ok: false, reason: "not-registered", message: `execution host ${JSON.stringify(text)} is not registered` };
}
