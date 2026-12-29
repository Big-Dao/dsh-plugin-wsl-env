/**
 * Thin public facade for the official-compatible `environment-wsl` and
 * `environment-wsl-config` provider core. Every symbol formerly implemented in
 * this file lives in a focused sibling module and is re-exported here under
 * its original name, so existing importers of `lib/environment-wsl-core.js`
 * (providers, `status`, `session-modes`, tests and `environment-wsl-schema`)
 * see the exact same export surface without import changes:
 *
 * - `./environment-installer-primitives.js` — shared wsl argv helpers, stdin
 *   copy with EPIPE absorption, bounded HTTP fetch, single-flight wrapper, and
 *   atomic `mktemp` staging / `mv -T` publish shell fragments (peer-free);
 * - `./environment-install-caches.js` — shared cache maps and test reset hooks;
 * - `./environment-diagnostics.js` — runtime preparation progress and
 *   workspace-changes recorder diagnostics;
 * - `./environment-daemon-stage.js` — protocol banner parsing, Node range check,
 *   daemon and `bwrap` scope-shim content-addressed staging;
 * - `./environment-node-bootstrap.js` — distro Node probing and managed Node
 *   download/upload bootstrap;
 * - `./environment-electron-runtime.js` — Linux Electron archive build, upload,
 *   opt-in root dependencies and Host V8 probe verification;
 * - `./environment-ripgrep-bootstrap.js` — distro ripgrep probing and managed
 *   `@vscode/ripgrep` SHA-512/SHA-256 bootstrap;
 * - `./environment-transport.js` — runtime preparation and the bwrap/scope
 *   `ExecHostTransport` (`createWslEnvironmentTransport`).
 *
 * Protocol framing stays inside `@deepseek-ai/dsh-exec-host/daemon.js`; the
 * modules above contribute content-addressed staging, managed runtimes,
 * fail-closed `bwrap` confinement and systemd user scope supervision.
 *
 * This is a TypeScript source built to `lib/environment-wsl-core.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-wsl-core
 */

export {
  DAEMON_NODE_RANGE,
  parseDaemonBanner,
  isSupportedDaemonNode,
  environmentDaemonCacheScript,
  BWRAP_SCOPE_SHIM_SOURCE,
  environmentBwrapShimCacheScript,
  stageBwrapShim,
  resolveDefaultDaemonPath,
  stageEnvironmentDaemon,
} from "./environment-daemon-stage.js";
export type {
  EnvironmentDaemonBanner,
  StageBwrapShimOptions,
  StageDaemonOptions,
} from "./environment-daemon-stage.js";

export {
  MANAGED_NODE_VERSION,
  resolveDistroNode,
  managedNodeBuildForArch,
  managedNodeDownloadScript,
  managedNodeUploadScript,
  installManagedNode,
  ensureDistroNode,
} from "./environment-node-bootstrap.js";
export type {
  ResolveNodeOptions,
  ManagedNodeBuild,
  InstallManagedNodeOptions,
  EnsureDistroNodeOptions,
} from "./environment-node-bootstrap.js";

export {
  managedElectronBuildForArch,
  managedElectronDownloadUrl,
  managedElectronUploadScript,
  managedElectronCheckScript,
  installManagedElectron,
  installElectronRuntimeDependencies,
  installElectronArchiveExtractor,
  ensureElectronRuntime,
} from "./environment-electron-runtime.js";
export type {
  DaemonRuntime,
  ManagedElectronBuild,
  InstallManagedElectronOptions,
  EnsureElectronOptions,
} from "./environment-electron-runtime.js";

export {
  MANAGED_RIPGREP_VERSION,
  RIPGREP_TARBALL_MAX_BYTES,
  isSupportedRipgrepVersion,
  managedRipgrepBuildForArch,
  managedRipgrepDownloadUrl,
  managedRipgrepCheckScript,
  managedRipgrepUploadScript,
  installManagedRipgrep,
  resolveDistroRipgrep,
  ensureDistroRipgrep,
} from "./environment-ripgrep-bootstrap.js";
export type {
  ManagedRipgrepBuild,
  InstallManagedRipgrepOptions,
  ResolveRipgrepOptions,
  EnsureDistroRipgrepOptions,
} from "./environment-ripgrep-bootstrap.js";

export {
  reportRuntimeProgress,
  runtimePreparationSnapshots,
  resetRuntimePreparation,
  reportWorkspaceChangesDiagnostic,
  workspaceChangesDiagnosticSnapshots,
  resetWorkspaceChangesDiagnostics,
} from "./environment-diagnostics.js";
export type {
  RuntimePreparationPhase,
  RuntimePreparationEvent,
  WorkspaceChangesDiagnostic,
} from "./environment-diagnostics.js";

export {
  DEFAULT_KILL_GRACE_MS,
  prepareWslEnvironmentRuntime,
  defaultStopScope,
  resolveReadonlySubpaths,
  environmentCacheReadonlySubpaths,
  createWslEnvironmentTransport,
} from "./environment-transport.js";
export type {
  SpawnedDaemonProcess,
  WslEnvironmentTransportOptions,
  PreparedWslEnvironmentRuntime,
} from "./environment-transport.js";

export {
  resetEnvironmentDaemonCacheForTests,
  resetDistroNodeCacheForTests,
  resetDistroRipgrepCacheForTests,
} from "./environment-install-caches.js";
