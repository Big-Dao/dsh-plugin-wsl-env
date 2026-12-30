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
export declare const stagedBwrapShims: Map<string, Promise<string>>;
export declare const stagedDaemons: Map<string, Promise<string>>;
export declare const stagedPtcAssets: Map<string, Promise<string>>;
export declare const verifiedNodes: Map<string, Promise<string>>;
export declare const resolvedRipgreps: Map<string, Promise<string | undefined>>;
export declare const managedNodeInstalls: Map<string, Promise<string>>;
export declare const managedElectronInstalls: Map<string, Promise<string>>;
export declare const managedRipgrepInstalls: Map<string, Promise<string>>;
export declare const ensuredRipgreps: Map<string, Promise<string>>;
/** Forget cached staged-daemon, bwrap-shim, PTC-asset, Node and Electron install entries (for tests). */
export declare function resetEnvironmentDaemonCacheForTests(): void;
/** Forget cached distro Node version checks (for tests). */
export declare function resetDistroNodeCacheForTests(): void;
/** Forget cached distro ripgrep lookups (for tests). */
export declare function resetDistroRipgrepCacheForTests(): void;
/** Clear in-flight managed install maps (`resetRuntimePreparation` companion). */
export declare function clearManagedInstallInFlight(): void;
