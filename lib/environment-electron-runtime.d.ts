/**
 * Linux Electron Node-mode runtime provisioning and verification: pinned
 * archive selection, staged ZIP extraction and SHA-256 publication, host
 * download with streaming progress into the distro cache, opt-in root package
 * installation for shared libraries and ZIP extractors, and Host V8 build
 * compatibility verification.
 *
 * Peer-free (`isSupportedDaemonNode` comes from `environment-daemon-stage.ts`).
 *
 * This is a TypeScript source built to `lib/environment-electron-runtime.js`;
 * edit THIS file and run `pnpm run build` — the artifact under `lib/` is
 * generated, and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-electron-runtime
 */
import type { RuntimePreparationEvent } from "./environment-diagnostics.js";
/** Execution runtime that hosts the WSL daemon process. */
export type DaemonRuntime = "node" | "electron";
/** Official GitHub Electron release download base used when no mirror is configured. */
export declare const DEFAULT_ELECTRON_DOWNLOAD_SOURCE = "https://github.com/electron/electron/releases/download";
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
