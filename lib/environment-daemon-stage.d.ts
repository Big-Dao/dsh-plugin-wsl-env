/**
 * Staging and verification of the official `@deepseek-ai/dsh-exec-host/daemon.js`
 * bundle and the `bwrap` scope shim inside a distro's content-addressed cache,
 * plus distro Node version compatibility checks.
 *
 * This is a TypeScript source built to `lib/environment-daemon-stage.js`; edit
 * THIS file and run `pnpm run build` — the artifact under `lib/` is generated,
 * and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-daemon-stage
 */
/** Upstream `dsh-exec-host/daemon.js` supported Node versions. */
export declare const DAEMON_NODE_RANGE = "^24.22.3 || >=26.13.1";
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
 * malformed; `stageEnvironmentDaemon` rejects such bundles.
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
 * @param protocolMajor - positive protocol major from `parseDaemonBanner`.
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
 * Build the distro-side `sh -c` script that stages `BWRAP_SCOPE_SHIM_SOURCE`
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
 * Deploy `BWRAP_SCOPE_SHIM_SOURCE` into the distro and return the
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
