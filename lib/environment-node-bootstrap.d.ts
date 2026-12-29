/**
 * Distro Node probing and the managed Node bootstrap installer (pinned
 * upstream `BOOTSTRAP_RELEASES` Node archive, `curl` download in the distro
 * with host-download + stdin-upload fallback, SHA-256 verification, staged
 * atomic publish).
 *
 * This is a TypeScript source built to `lib/environment-node-bootstrap.js`;
 * edit THIS file and run `pnpm run build` — the artifact under `lib/` is
 * generated, and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-node-bootstrap
 */
/** The pinned Node release the managed bootstrap installs. */
export declare const MANAGED_NODE_VERSION: string;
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
 * `DAEMON_NODE_RANGE`. Caches success per `(wslPath, distro, nodePath)`;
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
 * binary when it satisfies `DAEMON_NODE_RANGE`; otherwise installs the
 * upstream-pinned managed Node (unless `bootstrap` is false) and verifies it.
 *
 * @param options - distro, node path, bootstrap and test seams.
 * @returns the node path to launch the daemon with.
 */
export declare function ensureDistroNode(options: EnsureDistroNodeOptions): Promise<string>;
