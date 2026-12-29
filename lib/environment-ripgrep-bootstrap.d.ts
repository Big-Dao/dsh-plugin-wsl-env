/**
 * Distro ripgrep probing (`>= 14.0.0`) and managed `@vscode/ripgrep-<target>`
 * bootstrap: upstream-pinned package integrity (SHA-512 SRI) and executable
 * SHA-256 checks, bounded tarball download, staged member extraction and
 * atomic publish in the distro's owned cache.
 *
 * This is a TypeScript source built to `lib/environment-ripgrep-bootstrap.js`;
 * edit THIS file and run `pnpm run build` — the artifact under `lib/` is
 * generated, and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-ripgrep-bootstrap
 */
/** The pinned ripgrep package release the managed bootstrap installs. */
export declare const MANAGED_RIPGREP_VERSION: string;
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
