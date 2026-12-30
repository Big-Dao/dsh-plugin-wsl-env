/**
 * Process-local in-flight and verified caches shared by the managed
 * environment staging and installer modules. Kept in one peer-free module so
 * the test reset hooks and `resetRuntimePreparation` clear exactly the same
 * maps the installers read, with no cross-module reset imports or cycles.
 *
 * This is a TypeScript source built to `lib/environment-install-caches.js`;
 * edit THIS file and run `pnpm run build` — the artifact under `lib/` is
 * generated, and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-install-caches
 */

export const stagedBwrapShims = new Map<string, Promise<string>>();
export const stagedDaemons = new Map<string, Promise<string>>();
export const stagedPtcAssets = new Map<string, Promise<string>>();
export const verifiedNodes = new Map<string, Promise<string>>();
export const resolvedRipgreps = new Map<string, Promise<string | undefined>>();
export const managedNodeInstalls = new Map<string, Promise<string>>();
export const managedElectronInstalls = new Map<string, Promise<string>>();
export const managedRipgrepInstalls = new Map<string, Promise<string>>();
export const ensuredRipgreps = new Map<string, Promise<string>>();

/** Forget cached staged-daemon, bwrap-shim, PTC-asset, Node and Electron install entries (for tests). */
export function resetEnvironmentDaemonCacheForTests(): void {
  stagedDaemons.clear();
  stagedBwrapShims.clear();
  stagedPtcAssets.clear();
  managedNodeInstalls.clear();
  managedElectronInstalls.clear();
}

/** Forget cached distro Node version checks (for tests). */
export function resetDistroNodeCacheForTests(): void {
  verifiedNodes.clear();
}

/** Forget cached distro ripgrep lookups (for tests). */
export function resetDistroRipgrepCacheForTests(): void {
  resolvedRipgreps.clear();
  managedRipgrepInstalls.clear();
  ensuredRipgreps.clear();
}

/** Clear in-flight managed install maps (`resetRuntimePreparation` companion). */
export function clearManagedInstallInFlight(): void {
  managedNodeInstalls.clear();
  managedElectronInstalls.clear();
  managedRipgrepInstalls.clear();
  ensuredRipgreps.clear();
}
