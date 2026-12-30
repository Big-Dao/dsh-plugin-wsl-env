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
export type WslHostHandleResolution = {
    readonly ok: true;
    readonly handle: string;
} | {
    readonly ok: false;
    readonly reason: WslHostHandleFailureReason;
    readonly message: string;
    readonly matches?: readonly string[];
};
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
export declare function resolveWslHostHandle(requested: string, registered: Iterable<unknown>): WslHostHandleResolution;
