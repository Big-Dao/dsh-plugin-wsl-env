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

import { isPosixAbsolute, normalizeLinuxPath } from "./paths.js";
import { WritableRootError, writableRootsForDistro } from "./writable-roots.js";
import { linuxHomePath } from "./wsl.js";

/** One mounted row's configured grants, recorded for the worktree-grant forgeability check. */
export interface ConfiguredWritableRootsSource {
  /** The row's shared `writableRoots` list. */
  writableRoots: readonly string[];
  /** The row's per-distro overrides. */
  writableRootsByDistro?: Readonly<Record<string, readonly string[]>> | undefined;
  /** The row's WSL executable, used only to expand a leading `~`. */
  wslPath: string;
}

const configuredSources = new Set<ConfiguredWritableRootsSource>();

/**
 * Register one live row's configured `writableRoots` so
 * `worktree-grants` can treat a grant covering the shared Git directory as
 * already forgeable — the same rule it applies to the shared policy's
 * `additionalWritableRoots`. The returned disposer removes the record.
 *
 * @param source - the row's root configuration.
 * @returns the unregister function.
 */
export function registerConfiguredWritableRoots(source: ConfiguredWritableRootsSource): () => void {
  configuredSources.add(source);
  return () => { configuredSources.delete(source); };
}

/**
 * The physical Linux roots configured by every live row for one distro.
 * `~` entries are expanded with their own row's distro home; per-distro
 * overrides use the same precedence as command confinement.
 *
 * @param distro - the distro the Session works in.
 * @param signal - optional cancellation for the home lookup.
 * @returns the resolved absolute Linux roots, deduplicated.
 */
export async function configuredWritableRootsForDistro(distro: string, signal?: AbortSignal): Promise<string[]> {
  const roots = new Set<string>();
  for (const source of configuredSources) {
    const configured = writableRootsForDistro({ configured: source.writableRoots, configuredByDistro: source.writableRootsByDistro }, distro);
    if (configured.length === 0) continue;
    const needsHome = configured.some((root) => root === "~" || root.startsWith("~/"));
    const home = needsHome
      ? await linuxHomePath(distro, { wslPath: source.wslPath, ...(signal === undefined ? {} : { signal }) })
      : "";
    for (const value of configured) roots.add(configuredRoot(value, home));
  }
  return [...roots];
}

/**
 * Expand and normalize one plugin-configured entry. Mirrors the resolver's
 * private helper; it stays here because the HMR-stable module may be the
 * previous release's copy, which has no such export.
 *
 * @param value - the configured entry.
 * @param home - the distro home for `~`.
 * @returns the normalized absolute Linux path.
 * @throws {WritableRootError} when the entry is not a distro absolute path.
 */
function configuredRoot(value: string, home: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\u0000")) {
    throw new WritableRootError(String(value), "must be a non-empty Linux path");
  }
  if (value === "~" || value.startsWith("~/")) {
    if (!isPosixAbsolute(home)) throw new WritableRootError(value, "cannot expand ~ without the distro home");
    return normalizeLinuxPath(value === "~" ? home : `${home}/${value.slice(2)}`);
  }
  if (value.startsWith("~")) throw new WritableRootError(value, "use ~/... or an absolute Linux path; ~user grants are not supported");
  if (!isPosixAbsolute(value)) throw new WritableRootError(value, "must be an absolute Linux path or start with ~/");
  return normalizeLinuxPath(value);
}
