/**
 * Provider core for official-compatible `environment-wsl` and
 * `environment-wsl-config` (`@deepseek-ai/dsh-exec-host`). It imports the
 * peer at runtime for the daemon and its pinned bootstrap release.
 *
 * Keeps protocol framing inside `@deepseek-ai/dsh-exec-host/daemon.js` while
 * contributing what the upstream local/SSH transports explicitly leave out:
 * content-addressed daemon staging in distro cache, distro Node validation and
 * managed bootstrap (`^24.22.3 || >=26.13.1`), distro-side `bwrap` confinement
 * (fail-closed), and systemd user scope supervision (`sessionSandbox: "auto"`).
 *
 * This is a TypeScript source built to `lib/environment-wsl-core.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-wsl-core
 */
import { spawn, type ChildProcess } from "node:child_process";
import type { ExecHostChannel, ExecHostTransport } from "@deepseek-ai/dsh-exec-host";
import { type AllowedDeviceName, type BwrapDenyMasks } from "./bwrap.js";
import { type SessionLimits } from "./session-scope.js";
import { type SocketIsolation } from "./socket-isolation.js";
/** Upstream `dsh-exec-host/daemon.js` supported Node versions. */
export declare const DAEMON_NODE_RANGE = "^24.22.3 || >=26.13.1";
/** The pinned Node release the managed bootstrap installs. */
export declare const MANAGED_NODE_VERSION: string;
/** The pinned ripgrep package release the managed bootstrap installs. */
export declare const MANAGED_RIPGREP_VERSION: string;
export declare const DEFAULT_KILL_GRACE_MS = 2000;
/** Parsed metadata from line 1 of `@deepseek-ai/dsh-exec-host/daemon.js`. */
export interface EnvironmentDaemonBanner {
    readonly version?: string;
    readonly protocol?: {
        readonly major: number;
        readonly minor: number;
    } | number;
    readonly protocolMajor?: number;
    readonly capabilities?: readonly string[];
    readonly node?: string;
}
/**
 * Parse the protocol-1.0 JSON banner carried on line 1 of `daemon.js`
 * (`// dsh-exec-host-daemon {...}`). Returns `undefined` when absent or
 * malformed; {@link stageEnvironmentDaemon} rejects such bundles.
 */
export declare function parseDaemonBanner(source: string | Buffer): EnvironmentDaemonBanner | undefined;
/**
 * Check whether a `node -v` string satisfies `@deepseek-ai/dsh-exec-host/daemon.js`
 * (`^24.22.3 || >=26.13.1`).
 *
 * @param version - raw stdout from `node -v` (with or without leading `v`).
 * @returns true when the runtime satisfies the daemon requirement.
 */
export declare function isSupportedDaemonNode(version: string): boolean;
/**
 * Build the distro-side `sh -c` script that stages `daemon.js` into the
 * content-addressed user cache inside the distro
 * (`~/.cache/dsh-wsl/environment/p<major>/<sha256>/daemon-<major>.js`),
 * verifies its sha256 digest before atomically moving it into place, and
 * prints the resolved Linux path to stdout.
 *
 * @param digest - lowercase 64-char hex sha256 digest of the daemon bundle.
 * @param protocolMajor - positive protocol major from {@link parseDaemonBanner}.
 * @returns shell script expecting daemon bytes on stdin.
 */
export declare function environmentDaemonCacheScript(digest: string, protocolMajor: number): string;
/**
 * The distro-side `bwrap` wrapper the transport puts first on the daemon's
 * PATH when it runs inside a persistent systemd user scope.
 *
 * The official exec-host daemon confines every command with its own
 * `bwrap --unshare-pid` runner. A new PID namespace makes the user manager's
 * local-transport authentication fail with ENODATA, so `systemctl --user`
 * (and `systemd-run --user`) cannot reach it even though the socket is
 * reachable. The persistent scope's cgroup already owns cleanup, so for a
 * `bwrap` whose parent is that staged daemon the wrapper drops only
 * `--unshare-pid` and runs the distro's real `bwrap`. Ordinary user `bwrap`
 * calls (and without a scope, every call) pass through untouched.
 *
 * The wrapping decision inspects the parent process carefully: only a parent
 * running the staged protocol-scoped daemon script (`~/.cache/dsh-wsl/environment/p<major>/<digest>/daemon-<major>.js`)
 * qualifies, regardless of any `serve`/`--stdio` arguments. The
 * argument scan only touches bwrap's own option region before the first `--`:
 * after that separator every argument belongs to the user's command and is
 * passed through verbatim.
 */
export declare const BWRAP_SCOPE_SHIM_SOURCE: string;
/**
 * Build the distro-side `sh -c` script that stages {@link BWRAP_SCOPE_SHIM_SOURCE}
 * under the content-addressed user cache and prints the directory to prepend
 * to `PATH`.
 *
 * @param digest - lowercase 64-char hex sha256 digest of the shim source.
 * @returns shell script expecting the shim bytes on stdin.
 */
export declare function environmentBwrapShimCacheScript(digest: string): string;
/** Options for {@link stageBwrapShim}. */
export interface StageBwrapShimOptions {
    /** Target WSL distro name (empty uses WSL default). */
    distro: string;
    /** `wsl.exe` path or `.mjs` test seam. */
    wslPath?: string;
    /** Cancellation signal. */
    signal?: AbortSignal;
    /** Injectable distro copy runner (tests substitute). */
    copy?: (script: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;
}
/**
 * Deploy {@link BWRAP_SCOPE_SHIM_SOURCE} into the distro and return the
 * directory that must precede the daemon's original `PATH`.
 *
 * @param options - distro and transport settings, plus a test seam.
 * @returns the shim directory inside the distro.
 */
export declare function stageBwrapShim(options: StageBwrapShimOptions): Promise<string>;
/**
 * Locate the official `@deepseek-ai/dsh-exec-host/daemon.js` bundle shipped by
 * the peer package.
 *
 * @returns host path to `daemon.js`.
 */
export declare function resolveDefaultDaemonPath(): string;
/** Forget cached staged-daemon lookups (for tests). */
export declare function resetEnvironmentDaemonCacheForTests(): void;
/** Forget cached distro Node version checks (for tests). */
export declare function resetDistroNodeCacheForTests(): void;
/** Forget cached distro ripgrep lookups (for tests). */
export declare function resetDistroRipgrepCacheForTests(): void;
/** Options for {@link stageEnvironmentDaemon}. */
export interface StageDaemonOptions {
    /** Target WSL distro name (empty uses WSL default). */
    distro: string;
    /** `wsl.exe` path or `.mjs` test seam. */
    wslPath?: string;
    /** Explicit host path to `daemon.js`; resolves peer export when omitted. */
    daemonPath?: string;
    /** Cancellation signal. */
    signal?: AbortSignal;
    /** Injectable host reader (tests substitute). */
    readSource?: (path: string) => Promise<Buffer>;
    /** Injectable distro copy runner (tests substitute). */
    copy?: (script: string, binary: Buffer) => Promise<string>;
}
/**
 * Deploy `daemon.js` into
 * `~/.cache/dsh-wsl/environment/p<major>/<sha256>/daemon-<major>.js` inside
 * the distro with host+distro sha256 verification. The bundle must carry a
 * protocol banner with a positive major. Caches successful staging per
 * `(wslPath, distro, digest, protocol major)`; failures are forgotten so
 * retries recover immediately.
 *
 * @param options - distro, transport, and optional test seams.
 * @returns staged Linux path inside the distro.
 */
export declare function stageEnvironmentDaemon(options: StageDaemonOptions): Promise<string>;
/** Options for {@link resolveDistroNode}. */
export interface ResolveNodeOptions {
    /** Target WSL distro name. */
    distro: string;
    /** `wsl.exe` path or `.mjs` test seam. */
    wslPath?: string;
    /** Node binary or command inside distro; defaults to `"node"`. */
    nodePath?: string;
    /** Cancellation signal. */
    signal?: AbortSignal;
    /** Injectable host runner (tests substitute). */
    run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}
/**
 * Probe the distro's Node runtime and fail closed unless it satisfies
 * {@link DAEMON_NODE_RANGE}. Caches success per `(wslPath, distro, nodePath)`;
 * forgets failures so installing Node inside WSL works without app restart.
 *
 * @param options - distro, node binary, and optional test runner.
 * @returns verified Node version string (trimmed).
 */
export declare function resolveDistroNode(options: ResolveNodeOptions): Promise<string>;
/** One target's pinned Node archive from the execution-host bootstrap release. */
export interface ManagedNodeBuild {
    /** Node's distribution target, such as `linux-x64`. */
    readonly target: string;
    /** Lowercase SHA-256 of the archive from the release's `SHASUMS256.txt`. */
    readonly sha256: string;
    /** Exact Node version. */
    readonly version: string;
}
/**
 * Resolve the pinned managed Node build for one distro architecture and libc.
 * glibc x64/arm64 and musl x64 (`linux-x64-musl`, as on Alpine WSL) are
 * supported; an unknown architecture or arm64 musl falls back to the system
 * Node with an explicit remedy.
 *
 * @param arch - `uname -m` output.
 * @param libc - Distro libc (`glibc` by default, or `musl`).
 * @returns the pinned build.
 * @throws {Error} when the release has no Linux build for this architecture/libc.
 */
export declare function managedNodeBuildForArch(arch: string, libc?: string): ManagedNodeBuild;
/**
 * The distro-side installer script: reuse a verified managed Node, otherwise
 * download the pinned archive with `curl`, verify its SHA-256, extract it into
 * the content-addressed cache and print the binary path. No shell string is
 * interpolated without quoting.
 *
 * @param build - pinned Node build.
 * @param source - HTTPS distribution base.
 * @returns `sh -c` script.
 */
export declare function managedNodeDownloadScript(build: ManagedNodeBuild, source: string): string;
/**
 * The host-upload fallback: read the verified archive from stdin, extract it
 * into the same cache and print the binary path. Used when the distro cannot
 * download directly (no `curl`, proxy, or network policy).
 *
 * @param build - pinned Node build.
 * @returns `sh -c` script expecting the archive on stdin.
 */
export declare function managedNodeUploadScript(build: ManagedNodeBuild): string;
/** Options for {@link installManagedNode}. */
export interface InstallManagedNodeOptions {
    /** Target WSL distro name (empty uses WSL default). */
    distro: string;
    /** `wsl.exe` path or `.mjs` test seam. */
    wslPath?: string;
    /** Cancellation signal. */
    signal?: AbortSignal;
    /** HTTPS distribution base; defaults to the upstream one. */
    source?: string;
    /** Override `uname -m` detection (tests). */
    arch?: string;
    /** Override libc detection (`glibc` or `musl`; tests). */
    libc?: "glibc" | "musl";
    /** Override the pinned build (tests). */
    build?: ManagedNodeBuild;
    /** Override distro shell runner (tests). */
    runShell?: (script: string, signal?: AbortSignal) => Promise<string>;
    /** Override the stdin archive upload (tests). */
    copyArchive?: (script: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;
    /** Override HTTPS fetch (tests). */
    fetchBytes?: (url: string, signal?: AbortSignal) => Promise<Buffer>;
}
/**
 * Install the pinned execution-host Node into a distro's user cache and return
 * its Linux path. Tries the distro's own `curl` first; if that fails (no
 * curl/proxy/network), downloads on this host, verifies the upstream SHA-256,
 * and streams the archive to the distro's `tar`.
 *
 * @param options - distro, source and test seams.
 * @returns managed Node binary path inside the distro.
 */
export declare function installManagedNode(options: InstallManagedNodeOptions): Promise<string>;
/** Options for {@link ensureDistroNode}. */
export interface EnsureDistroNodeOptions extends ResolveNodeOptions {
    /** Install the pinned managed Node when the system Node is missing or unsupported. Default true. */
    bootstrap?: boolean;
    /** HTTPS distribution base for the managed Node. */
    source?: string;
    /** Override `uname -m` detection (tests). */
    arch?: string;
    /** Override libc detection (`glibc` or `musl`; tests). */
    libc?: "glibc" | "musl";
    /** Override the managed install (tests). */
    install?: (signal?: AbortSignal) => Promise<string>;
}
/**
 * Ensure a distro has a daemon-compatible Node. Uses the configured/system
 * binary when it satisfies {@link DAEMON_NODE_RANGE}; otherwise installs the
 * upstream-pinned managed Node (unless `bootstrap` is false) and verifies it.
 *
 * @param options - distro, node path, bootstrap and test seams.
 * @returns the node path to launch the daemon with.
 */
export declare function ensureDistroNode(options: EnsureDistroNodeOptions): Promise<string>;
/** Execution runtime that hosts the WSL daemon process. */
export type DaemonRuntime = "node" | "electron";
/** One official Electron Linux archive used as the Linux daemon runtime. */
export interface ManagedElectronBuild {
    readonly version: string;
    readonly target: "linux-x64" | "linux-arm64";
    readonly sha256: string;
}
/**
 * Select the pinned Linux Electron archive for the distro architecture.
 * Electron's Node mode uses the same V8 build as the Desktop Host, so
 * `node:v8` exec-host frames stay compatible across Windows and Linux.
 *
 * @param arch - `uname -m` output.
 * @param version - Electron version; empty uses the Host's Electron version.
 * @param sha256 - optional explicit checksum for a non-pinned version/target.
 * @returns archive identity.
 */
export declare function managedElectronBuildForArch(arch: string, version?: string, sha256?: string): ManagedElectronBuild;
/** Official Electron release archive URL for one build. */
export declare function managedElectronDownloadUrl(build: ManagedElectronBuild, source?: string): string;
/** Distro-side extraction script expecting the verified Electron zip on stdin. */
export declare function managedElectronUploadScript(build: ManagedElectronBuild): string;
/**
 * Cheap no-network check for an already verified Electron archive in the distro.
 *
 * The check decides whether a download can be skipped, so it trusts whatever
 * the cache directory holds. It therefore walks the same guarded path as the
 * upload script: if any parent below HOME is a symlink (a redirected cache
 * holding an `electron` binary and a matching `archive.sha256`), the check
 * refuses instead of reporting a cache hit. A cache miss prints nothing, which
 * the caller treats as "not installed".
 */
export declare function managedElectronCheckScript(build: ManagedElectronBuild): string;
/** User-facing preparation phase for the managed Electron runtime. */
export type RuntimePreparationPhase = "checking" | "downloading" | "verifying" | "installing" | "dependencies" | "probing" | "ready" | "error";
/** Progress event emitted while preparing a distro's Electron runtime. */
export interface RuntimePreparationEvent {
    distro: string;
    phase: RuntimePreparationPhase;
    loadedBytes?: number;
    totalBytes?: number;
    message?: string;
    timestamp: number;
}
/** Record and publish one runtime preparation event. @param event - progress to store. */
export declare function reportRuntimeProgress(event: RuntimePreparationEvent): void;
/** Return the latest runtime preparation state for each distro. */
export declare function runtimePreparationSnapshots(): RuntimePreparationEvent[];
/** Clear all in-memory preparation state (tests / plugin reload). */
export declare function resetRuntimePreparation(): void;
/** Last diagnostic stage observed for one remote Session's workspace-changes recorder. */
export interface WorkspaceChangesDiagnostic {
    sessionId: string;
    stage: string;
    error?: string;
    entries?: number;
    timestamp: number;
}
/** Record the latest non-secret recorder diagnostic stage. @param sessionId - Session or "global". @param stage - stable stage/error marker. @param detail - optional error text or entry count. */
export declare function reportWorkspaceChangesDiagnostic(sessionId: string, stage: string, detail?: string | number): void;
/** Return latest workspace-changes diagnostics per Session. */
export declare function workspaceChangesDiagnosticSnapshots(): WorkspaceChangesDiagnostic[];
/** Clear diagnostics (tests). */
export declare function resetWorkspaceChangesDiagnostics(): void;
/** Options for {@link installManagedElectron}. */
export interface InstallManagedElectronOptions {
    distro: string;
    wslPath?: string;
    version?: string;
    sha256?: string;
    source?: string;
    signal?: AbortSignal;
    arch?: string;
    build?: ManagedElectronBuild;
    /** Allow installing a missing ZIP extractor as distro root; default false. */
    autoInstallSystemLibs?: boolean;
    runShell?: (script: string, signal?: AbortSignal) => Promise<string>;
    copyArchive?: (script: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;
    /** Override installing a ZIP extractor when the distro has none (tests). */
    repairExtractor?: (signal?: AbortSignal) => Promise<void>;
    fetchBytes?: (url: string, signal?: AbortSignal) => Promise<Buffer>;
    onProgress?: (event: Omit<RuntimePreparationEvent, "distro" | "timestamp">) => void;
}
/**
 * Download the verified official Linux Electron zip on the Host and stream it
 * into the distro's owned cache. Returns the Electron executable path.
 */
export declare function installManagedElectron(options: InstallManagedElectronOptions): Promise<string>;
/**
 * Install the Linux shared libraries the Electron binary needs. Minimal Debian,
 * Fedora, openSUSE and Arch installations lack glib/GTK/NSS/ALSA even though
 * Electron is only used as a Node-mode runtime. The command runs as distro root
 * through `wsl.exe -u root` and therefore REFUSES to run unless
 * `autoInstallSystemLibs` is explicitly `true`. apt uses Debian 13/Ubuntu 24 t64
 * names with their older alternatives; dnf/zypper/pacman use native names.
 * pacman uses `-S --needed --noconfirm` (never `-Sy` partial upgrade or `-Syu`
 * full system upgrade mid-install).
 *
 * @param options - distro, wsl executable, opt-in flag, cancellation and a test runner seam.
 * @returns when the distro package manager finished successfully.
 */
export declare function installElectronRuntimeDependencies(options: {
    distro: string;
    wslPath?: string;
    /** Explicit opt-in for running package installation as distro root. Default false. */
    autoInstallSystemLibs?: boolean;
    signal?: AbortSignal;
    run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}): Promise<void>;
/**
 * Install `unzip` as distro root when a minimal userspace has no ZIP extractor
 * at all (debian:stable-slim ships neither unzip, bsdtar, python3 nor Perl's
 * IO::Uncompress::Unzip). Only invoked after the upload script exits with its
 * extractor-missing sentinel; the already downloaded archive is then uploaded
 * again without re-downloading.
 *
 * @param options - distro, wsl executable, cancellation and a test runner seam.
 * @returns when the distro package manager finished successfully.
 */
export declare function installElectronArchiveExtractor(options: {
    distro: string;
    wslPath?: string;
    /** Explicit opt-in for running package installation as distro root. Default false. */
    autoInstallSystemLibs?: boolean;
    signal?: AbortSignal;
    run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}): Promise<void>;
/** Options for {@link ensureElectronRuntime}. */
export interface EnsureElectronOptions {
    distro: string;
    wslPath?: string;
    electronPath?: string;
    electronVersion?: string;
    electronSha256?: string;
    electronSource?: string;
    /** Expected Host V8 build; defaults to this process's V8 (Electron Host). */
    expectedV8?: string;
    /** Allow installing missing Linux shared libraries or unzip as distro root; default false. */
    autoInstallSystemLibs?: boolean;
    signal?: AbortSignal;
    run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
    install?: (signal?: AbortSignal) => Promise<string>;
    /** Override automatic installation of missing Linux shared libraries (tests). */
    repairDependencies?: (signal?: AbortSignal) => Promise<void>;
    onProgress?: InstallManagedElectronOptions["onProgress"];
}
/**
 * Prepare and verify the Linux Electron Node-mode runtime. Refuses a runtime
 * whose V8 build differs from the Host, because rc.4 exec-host frames use
 * `node:v8` serialization and cannot cross incompatible V8 builds.
 */
export declare function ensureElectronRuntime(options: EnsureElectronOptions): Promise<string>;
/** One pinned `@vscode/ripgrep-<target>` package the managed bootstrap installs. */
export interface ManagedRipgrepBuild {
    readonly version: string;
    readonly target: string;
    readonly package: string;
    readonly integrity: string;
    readonly member: string;
    readonly executableSha256: string;
}
/** Largest ripgrep tarball accepted from the registry. */
export declare const RIPGREP_TARBALL_MAX_BYTES: number;
/** Whether a `rg --version` output reports ripgrep 14.0.0 or later. */
export declare function isSupportedRipgrepVersion(output: string): boolean;
/**
 * Select the pinned `@vscode/ripgrep-<arch>` package for a distro architecture.
 *
 * @param arch - `uname -m` output.
 * @returns the pinned package build.
 * @throws {RangeError} when the pinned release has no Linux build for this architecture.
 */
export declare function managedRipgrepBuildForArch(arch: string): ManagedRipgrepBuild;
/** Registry URL for one pinned ripgrep package tarball. */
export declare function managedRipgrepDownloadUrl(build: ManagedRipgrepBuild, source?: string): string;
/** Cheap no-network check for an already verified managed ripgrep in the distro. */
export declare function managedRipgrepCheckScript(build: ManagedRipgrepBuild): string;
/** Distro-side verifier and installer script expecting the pinned tarball on stdin. */
export declare function managedRipgrepUploadScript(build: ManagedRipgrepBuild): string;
/** Options for {@link installManagedRipgrep}. */
export interface InstallManagedRipgrepOptions {
    distro: string;
    wslPath?: string;
    /** Registry base; default `https://registry.npmjs.org`. */
    source?: string;
    signal?: AbortSignal;
    arch?: string;
    build?: ManagedRipgrepBuild;
    runShell?: (script: string, signal?: AbortSignal) => Promise<string>;
    copyArchive?: (script: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;
    fetchBytes?: (url: string, signal?: AbortSignal) => Promise<Buffer>;
}
/**
 * Download the pinned ripgrep tarball on the host, verify its SHA-512 SRI
 * integrity, stream it into the distro's owned cache, and verify the extracted
 * executable's SHA-256 and `--version` before atomically publishing it.
 */
export declare function installManagedRipgrep(options: InstallManagedRipgrepOptions): Promise<string>;
/** Options for {@link resolveDistroRipgrep}. */
export interface ResolveRipgrepOptions {
    /** Target WSL distro name. */
    distro: string;
    /** `wsl.exe` path or `.mjs` test seam. */
    wslPath?: string;
    /** Optional explicit ripgrep path or command name inside the distro. */
    ripgrepPath?: string;
    /** Cancellation signal. */
    signal?: AbortSignal;
    /** Injectable runner (tests substitute). */
    run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}
/**
 * Probe an in-distro ripgrep executable and verify `rg --version` >= 14.0.0.
 * A missing/incompatible default `rg` returns undefined; an explicitly
 * configured absolute path that cannot be verified throws.
 */
export declare function resolveDistroRipgrep(options: ResolveRipgrepOptions): Promise<string | undefined>;
/** Options for {@link ensureDistroRipgrep}. */
export interface EnsureDistroRipgrepOptions extends ResolveRipgrepOptions {
    /** Install the pinned ripgrep package when no compatible system `rg` exists; default true. */
    bootstrap?: boolean;
    /** Registry base for the pinned ripgrep package; default `https://registry.npmjs.org`. */
    source?: string;
    arch?: string;
    runShell?: InstallManagedRipgrepOptions["runShell"];
    copyArchive?: InstallManagedRipgrepOptions["copyArchive"];
    fetchBytes?: InstallManagedRipgrepOptions["fetchBytes"];
    /** Override the managed install (tests). */
    install?: (signal?: AbortSignal) => Promise<string>;
}
/**
 * Ensure a distro has a compatible ripgrep for the daemon `--ripgrep` flag:
 * reuse a system/explicit executable only after verifying `rg --version >=
 * 14.0.0`; otherwise install the pinned package with SHA-512/SHA-256
 * verification (unless `bootstrap` is false).
 */
export declare function ensureDistroRipgrep(options: EnsureDistroRipgrepOptions): Promise<string | undefined>;
/** Subset of `ChildProcess` required by {@link WslEnvironmentTransportOptions.spawnProcess}. */
export type SpawnedDaemonProcess = Pick<ChildProcess, "stdin" | "stdout" | "stderr" | "kill" | "on">;
/** Configuration & injectable seams for {@link createWslEnvironmentTransport}. */
export interface WslEnvironmentTransportOptions {
    /** Target WSL distro name (empty selects WSL default). */
    distro: string;
    /** Path to `wsl.exe` or `.mjs` fake. */
    wslPath?: string;
    /** WSL-native working directory inside the distro (Linux or same-distro UNC); defaults to distro home. */
    cwd?: string;
    /** Whether to wrap the daemon in `bwrap`; fail-closed when true. Default true. */
    sandbox?: boolean;
    /** Sandbox mode; defaults to `"workspace-write"`. `"danger-full-access"` skips `bwrap`. */
    sandboxMode?: "workspace-write" | "read-only" | "danger-full-access";
    /** WSL-native workspace root to bind read-write under `workspace-write`; defaults to `cwd` or home. */
    workspaceRoot?: string;
    /** Session systemd user scope stance: `"auto"` (default), `true` (require), or `false`. */
    sessionSandbox?: boolean | "auto";
    /** Optional cgroup bounds applied when spawning under systemd scope. */
    sessionLimits?: SessionLimits;
    /** WSL interop visibility (`visible`, `masked`, `disabled`); unset or `visible` leaves `/mnt` untouched. */
    interopVisibility?: "visible" | "masked" | "disabled";
    /** Socket masking stance (`off`, `session-bus`, `strict`). */
    socketIsolation?: SocketIsolation;
    /** Distro paths hidden inside confined sessions (`bwrap`). */
    denyReads?: readonly string[];
    /** Network namespace policy (`"inherit"` or `"none"`). */
    networkIsolation?: "inherit" | "none";
    /** Extra physical Linux directories to bind read-write under `workspace-write`. */
    writableRoots?: readonly string[];
    /**
     * Per-distro overrides of {@link writableRoots}: a distro named here binds
     * exactly that list instead, and an empty list binds nothing extra there.
     */
    writableRootsByDistro?: Readonly<Record<string, readonly string[]>>;
    /** Physical Linux subpaths to re-bind read-only under `workspace-write`. */
    readonlySubpaths?: readonly string[];
    /** Resolved socket paths to shadow with `/dev/null`. */
    socketMasks?: readonly string[];
    /** Shadow `/run/WSL` inside `bwrap`. */
    maskInterop?: boolean;
    /** Physical paths to hide inside `bwrap`. */
    denyMasks?: BwrapDenyMasks;
    /** Allowlisted device names (`allowDevices`) to verify and pass through the daemon profile. */
    allowDevices?: readonly AllowedDeviceName[];
    /** Receives diagnostics for skipped `allowDevices` entries (never fatal). */
    onDiagnostic?: (message: string) => void;
    /** Daemon runtime: official Node (default) or Linux Electron's matching Node mode. */
    daemonRuntime?: DaemonRuntime;
    /** Preinstalled Electron binary inside distro; empty provisions the pinned release. */
    electronPath?: string;
    /** Electron release to provision; empty follows the Host Electron version. */
    electronVersion?: string;
    /** Explicit archive SHA-256 for a non-pinned Electron release. */
    electronSha256?: string;
    /** Release download base; default GitHub Electron releases. */
    electronSource?: string;
    /** Expected Host V8 build (tests override; defaults to process.versions.v8). */
    hostV8?: string;
    /** Node binary inside distro; defaults to `"node"`. */
    nodePath?: string;
    /** Install the pinned managed Node when the distro Node is missing/unsupported; default true. */
    bootstrapNode?: boolean;
    /** HTTPS distribution base for the managed Node; default `https://nodejs.org/dist`. */
    nodeSource?: string;
    /** Allow installing missing Electron system packages / ZIP extractor as distro root via `wsl.exe -u root`; default false. */
    autoInstallSystemLibs?: boolean;
    /** Host path to `daemon.js`; resolves peer export when omitted. Must carry a protocol banner with a positive major. */
    daemonPath?: string;
    /** Optional explicit ripgrep binary path/command inside distro (`""` auto-probes `rg`). */
    ripgrepPath?: string;
    /** Install the pinned ripgrep package when no compatible system `rg` exists; default true. */
    bootstrapRipgrep?: boolean;
    /** npm registry base for the pinned ripgrep package; default `https://registry.npmjs.org`. */
    ripgrepSource?: string;
    /** Additional grace (ms) added to `context.killGraceMs` before forcing SIGKILL. */
    killGraceMs?: number;
    /** Override daemon staging (tests). */
    stageDaemon?: (signal?: AbortSignal) => Promise<string>;
    /** Override managed-Node resolution (tests); returns the Node path to launch. */
    ensureNode?: (signal?: AbortSignal) => Promise<string>;
    /** Override Electron runtime verification/provision (tests); returns the Electron path. */
    ensureElectron?: (signal?: AbortSignal) => Promise<string>;
    /** Override automatic installation of missing Linux shared libraries (tests). */
    repairDependencies?: (signal?: AbortSignal) => Promise<void>;
    /** Progress reporter for managed Electron runtime checks/downloads. */
    onRuntimeProgress?: (event: RuntimePreparationEvent) => void;
    /** Override ripgrep lookup (tests). */
    resolveRipgrep?: (signal?: AbortSignal) => Promise<string | undefined>;
    /** Override bwrap usability probe (tests). */
    checkBwrap?: (signal?: AbortSignal) => Promise<boolean>;
    /**
     * Override the physical directory check (tests). It replaces the check for
     * the workspace root and for every effective writable root; the default runs
     * `ensureWritableRoots` once over the whole list.
     */
    checkWorkspaceRoot?: (root: string, signal?: AbortSignal) => Promise<void>;
    /** Override systemd scope probe runner (tests). */
    probeScope?: (argv: string[]) => Promise<string>;
    /** Override bwrap scope-shim staging (tests); returns the directory to put first on the daemon's PATH. */
    stageBwrapShim?: (signal?: AbortSignal) => Promise<string>;
    /** Override socket isolation probe runner (tests). */
    probeSockets?: (argv: string[]) => Promise<string>;
    /** Override allowDevices probe runner (tests). */
    probeAllowDevices?: (argv: string[]) => Promise<string>;
    /** Official remote-workspace placeholder store; only scanned when defined (never reads host `~/.dsh` in unit tests). */
    remoteWorkspaceStore?: string;
    /** Override registered Layer B workspace discovery (tests). */
    discoverRegisteredWorkspaces?: (signal?: AbortSignal) => Promise<readonly string[]>;
    /** Override physical-directory filter probe for auto-discovered Layer B workspaces (tests). */
    probeAutoWorkspaceRoots?: (argv: string[]) => Promise<string>;
    /** Notified whenever a daemon channel opens so the owner can track live bound roots and idle-recycle (#189). */
    onChannelOpen?: (info: {
        readonly channel: ExecHostChannel;
        readonly distro: string;
        readonly confined: boolean;
        readonly sandboxMode: string;
        readonly workspaceRoot: string;
        readonly boundRoots: readonly string[];
    }) => void;
    /** Override denyReads physical probe runner (tests). */
    probeDenyReads?: (argv: string[]) => Promise<string>;
    /** Override distro home resolution (tests). */
    resolveHome?: (signal?: AbortSignal) => Promise<string>;
    /** Override process spawn (tests). */
    spawnProcess?: (command: string, args: readonly string[]) => SpawnedDaemonProcess;
    /** Override systemd scope stop helper (tests). */
    stopScope?: (options: {
        wslPath: string;
        distro: string;
        unit: string;
    }) => void;
    /** Override systemd unit token generator (tests). */
    token?: () => string;
}
/** Resolved daemon binary and optional launch-env prefix after runtime preparation. */
export interface PreparedWslEnvironmentRuntime {
    /** Official Node or Linux Electron Node-mode executable to launch inside the distro. */
    readonly nodeBinary: string;
    /** Leading environment assignments for the daemon child. */
    readonly runtimePrefix: readonly string[];
}
/**
 * Prepare the daemon runtime for one distro, publishing progress events for the
 * remote-workspace flow. This is the runtime half of the transport's `open`, called
 * separately when the wizard prepares a host before creating a Session: the
 * first managed Electron provision can outlast the exec-host connection
 * deadline, and aborting it would discard the download.
 *
 * @param options - runtime-related transport options and test seams.
 * @param signal - cancellation for this preparation.
 * @returns the runtime binary and the env prefix preparing it requires.
 */
export declare function prepareWslEnvironmentRuntime(options: WslEnvironmentTransportOptions, signal?: AbortSignal): Promise<PreparedWslEnvironmentRuntime>;
/**
 * Default scope stop helper: spawns `wsl.exe ... --exec systemctl --user stop <unit>.scope`
 * fire-and-forget, swallowing spawn errors. Both the child and its watchdog
 * timer are `unref()`ed so a hung `systemctl stop` never keeps the Host process
 * alive, and the timer kills the stopper after `timeoutMs` (default 8s).
 *
 * @param options - wsl path, distro and bare unit name.
 * @param deps - optional spawn and timeout seams (tests).
 */
export declare function defaultStopScope({ wslPath, distro, unit }: {
    wslPath: string;
    distro: string;
    unit: string;
}, deps?: {
    spawn?: typeof spawn;
    timeoutMs?: number;
}): void;
/**
 * Validate the operator's `readonlySubpaths` for one profile: each must be
 * a physical-looking absolute Linux path inside the workspace or a writable
 * grant. A subpath elsewhere would either be refused by bwrap (missing
 * source) or mean nothing (already read-only under `/`), so it is rejected
 * before any process starts.
 *
 * @param subpaths - the configured entries.
 * @param writableRoots - the workspace root and the effective grants.
 * @returns normalized subpaths, deduplicated, in configured order.
 * @throws {Error} naming the first entry that is not a subpath of a writable root.
 */
export declare function resolveReadonlySubpaths(subpaths: readonly string[] | undefined, writableRoots: readonly string[]): string[];
/**
 * The plugin's environment cache (`~/.cache/dsh-wsl/environment`: the staged
 * daemon, the bwrap scope shim and the managed Node/Electron runtimes)
 * whenever a writable bind of this profile covers it. Under `workspace-write`
 * a grant of `~` or `~/.cache` — or a workspace that is the home directory —
 * would otherwise let any confined command, and any unconfined single-shot
 * call inside this profile, replace the cached daemon or shim and with it the
 * isolation of every later command. The outer profile re-binds that
 * directory read-only after the writable binds; a nested bwrap cannot gain
 * write access to it again, and the daemon stages or refreshes the cache
 * before the profile starts, never through it.
 *
 * A workspace outside `$HOME` with no grant covering the cache needs nothing:
 * the cache is already read-only under `--ro-bind / /`. The directory is
 * derived from the plugin's own staged paths (it exists by the time the
 * profile is built) rather than from a home probe, so no extra WSL call is
 * made and a custom `daemonPath` outside the cache adds no bind.
 *
 * @param options - the workspace root, the effective grants and the plugin's staged paths.
 * @returns zero or one directory to re-bind read-only.
 */
export declare function environmentCacheReadonlySubpaths(options: {
    workspaceRoot: string;
    writableRoots: readonly string[];
    pluginPaths: readonly (string | undefined)[];
}): string[];
/**
 * Create an official `ExecHostTransport` that runs `@deepseek-ai/dsh-exec-host/daemon.js`
 * inside a WSL distro over stdio, wrapped in `bwrap` and (when usable/enabled)
 * a transient systemd user scope with `sessionLimits` and `killGraceMs` escalation.
 *
 * @param options - transport configuration and optional test seams.
 * @returns `ExecHostTransport` ready to pass to `ctx.execHosts.register`.
 */
export declare function createWslEnvironmentTransport(options: WslEnvironmentTransportOptions): ExecHostTransport;
