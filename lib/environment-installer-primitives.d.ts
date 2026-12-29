/**
 * Shared host-side and shell-fragment primitives for the managed environment
 * installers (Node, Electron, ripgrep), daemon staging and transport argv.
 *
 * Extracted from `environment-wsl-core.ts` so every installer uses one
 * `wsl.exe` argv builder, one stdin-copy round trip with EPIPE absorption,
 * one bounded HTTP fetcher, and one single-flight map policy. Pure Node and
 * peer-free (`@deepseek-ai/*` is never imported here).
 *
 * This is a TypeScript source built to `lib/environment-installer-primitives.js`;
 * edit THIS file and run `pnpm run build` — the artifact under `lib/` is
 * generated, and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-installer-primitives
 */
/** Lowercase 64-char hex sha256 digest shape shared by content-addressed scripts. */
export declare const DIGEST_RE: RegExp;
/** How long one stdin copy into the distro may take before it is abandoned. */
export declare const COPY_TIMEOUT_MS = 120000;
/** How long one managed archive download (or root package install) may take. */
export declare const FETCH_TIMEOUT_MS: number;
/**
 * Translate `.mjs` test fake paths to `[process.execPath, wslPath]` just like
 * `sandbox-core.ts` and `wsl.ts` do so cross-platform tests never depend on PATH.
 *
 * @param wslPath - configured `wsl.exe` executable or fake `.mjs` path.
 * @returns command argv prefix for host spawns.
 */
export declare function wslCommand(wslPath: string): string[];
/**
 * Translate a full probe argv whose first element is a fake `.mjs` `wslPath`
 * so `.mjs` test seams run under `node` without assuming an executable bit.
 *
 * @param wslPath - configured `wsl.exe` executable or fake `.mjs` path.
 * @param argv - full command argv starting with `wslPath`.
 * @returns argv ready for host spawn/exec.
 */
export declare function wslProbeArgv(wslPath: string, argv: readonly string[]): string[];
/** Quote one string for a POSIX shell's single-quoted word. */
export declare function shellQuote(value: string): string;
/**
 * Stream a host script + binary stdin to WSL (or fake `.mjs` script) and
 * return trimmed stdout.
 *
 * @param wslPath - `wsl.exe` or `.mjs` fake.
 * @param distro - distro name (empty uses default).
 * @param script - `sh -c` body.
 * @param payload - stdin bytes.
 * @param signal - optional cancellation.
 * @returns trimmed stdout text.
 */
export declare function copyStdinToDistro(wslPath: string, distro: string, script: string, payload: Buffer, signal?: AbortSignal): Promise<string>;
/**
 * Default distro `sh -c` runner shared by the Node, Electron and ripgrep
 * installers when no `runShell` test seam is supplied.
 *
 * @param wslPath - `wsl.exe` path or `.mjs` test seam.
 * @param distro - target distro (empty uses default).
 * @param script - `sh -c` body.
 * @param signal - optional cancellation.
 * @returns captured stdout.
 */
export declare function runDistroShellScript(wslPath: string, distro: string, script: string, signal?: AbortSignal): Promise<string>;
/** Options for {@link fetchArchiveBytes}. */
export interface FetchArchiveBytesOptions {
    /** Caller cancellation; combined with the fetch deadline. */
    signal?: AbortSignal;
    /** Maximum accepted archive size in bytes (rejects larger announcements and bodies). */
    maxBytes?: number;
    /** Streaming progress hook; when set, the body is read incrementally through `getReader()`. */
    onBytes?: (loadedBytes: number, totalBytes?: number) => void;
}
/**
 * Default HTTPS archive downloader shared by the managed installers.
 *
 * - Always bounded by {@link FETCH_TIMEOUT_MS} combined with the caller's signal
 *   (`AbortSignal.any` when a signal is present).
 * - Rejects non-2xx responses with `<status> <statusText>`.
 * - With `maxBytes`, refuses an announced `content-length` over the ceiling
 *   before buffering (cancelling the body) and checks the received byte length.
 * - With `onBytes`, drains `response.body` in chunks while reporting
 *   `(loadedBytes, totalBytes)` (`totalBytes` undefined when unknown).
 *   Without `onBytes`, reads `arrayBuffer()` once (still enforcing `maxBytes`).
 *
 * Calls the runtime global `fetch` so tests that replace `globalThis.fetch`
 * observe the download.
 */
export declare function fetchArchiveBytes(url: string, options?: FetchArchiveBytesOptions): Promise<Buffer>;
/**
 * Share one in-flight promise per key in `map` and race each caller's own
 * cancellation against it. `start` runs at most once per live key and receives
 * no caller signal from this helper (callers pass `{ ...options, signal: undefined }`
 * to their unshared attempt so the first caller's abort never kills shared work).
 *
 * The entry is removed when `pending` settles (success or failure): the durable
 * cache lives inside the distro's filesystem, re-checked by the next call, so a
 * failure never poisons retries and a success never hides a later policy change.
 */
export declare function runSingleFlight<T>(map: Map<string, Promise<T>>, key: string, signal: AbortSignal | undefined, start: () => Promise<T>): Promise<T>;
/**
 * The `mktemp` staging root + EXIT/signal trap prelude shared by the Node,
 * Electron and ripgrep install scripts. `parent` must already be defined.
 */
export declare function managedStageRootLines(tmpPrefix: string): string[];
/**
 * The atomic publish block shared by the Node, Electron and ripgrep install
 * scripts: move a previous `$dir` aside into a sibling `old` dir, `mv -T` the
 * staged tree (`$stage` or `$out`) into `$dir`, clean traps/staging on success,
 * and restore the previous `$dir` on failure. `target` holds the path printed
 * to stdout on success.
 */
export declare function publishManagedStageLines(tmpPrefix: string, stageVar: string): string[];
