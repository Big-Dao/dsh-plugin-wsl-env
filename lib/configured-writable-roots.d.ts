/**
 * Live row registration of configured `writableRoots`, kept apart from the
 * pure root-resolution module for HMR compatibility.
 *
 * A long-lived WSL session can retain the previous release's copy of
 * `writable-roots.js` during a live plugin update. A new module that imports
 * names first exported from that file in the newer release then fails to link
 * (`does not provide an export named ...`), the row enters FAILED, and the
 * host rolls the update back. These live-registration APIs therefore live in
 * their own module, new in this release, so the incoming modules never depend
 * on a name added to an old module that may still be cached.
 *
 * @module dsh-plugin-wsl-env/configured-writable-roots
 */
/** One mounted row's configured grants, recorded for the worktree-grant forgeability check. */
export interface ConfiguredWritableRootsSource {
    /** The row's shared `writableRoots` list. */
    writableRoots: readonly string[];
    /** The row's per-distro overrides. */
    writableRootsByDistro?: Readonly<Record<string, readonly string[]>> | undefined;
    /** The row's WSL executable, used only to expand a leading `~`. */
    wslPath: string;
}
/**
 * Register one live row's configured `writableRoots` so
 * `worktree-grants` can treat a grant covering the shared Git directory as
 * already forgeable — the same rule it applies to the shared policy's
 * `additionalWritableRoots`. The returned disposer removes the record.
 *
 * @param source - the row's root configuration.
 * @returns the unregister function.
 */
export declare function registerConfiguredWritableRoots(source: ConfiguredWritableRootsSource): () => void;
/**
 * The physical Linux roots configured by every live row for one distro.
 * `~` entries are expanded with their own row's distro home; per-distro
 * overrides use the same precedence as command confinement.
 *
 * @param distro - the distro the Session works in.
 * @param signal - optional cancellation for the home lookup.
 * @returns the resolved absolute Linux roots, deduplicated.
 */
export declare function configuredWritableRootsForDistro(distro: string, signal?: AbortSignal): Promise<string[]>;
