/**
 * Peer-free resolution, validation, and content-addressed WSL staging for the
 * PTC child worker bundle (`@deepseek-ai/dsh-ptc-runtime-node/process`) and
 * the plugin's multiplexing launcher (`WSL_PTC_LAUNCHER_SOURCE`).
 *
 * This is a TypeScript source built to `lib/ptc-wsl-stage.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/ptc-wsl-stage
 */
/** Options for {@link resolveDefaultPtcProcessPath}. */
export interface ResolvePtcProcessOptions {
    /** Explicit host path override; returned verbatim when non-empty. */
    bootstrapPath?: string;
    /** Additional module resolution anchor paths or file URLs. */
    searchAnchors?: readonly string[];
}
/**
 * Locate the self-contained upstream `@deepseek-ai/dsh-ptc-runtime-node/process`
 * (`lib/process.js`) bundle from the host package graph without importing it.
 *
 * @param options - optional explicit path override and extra resolution anchors.
 * @returns absolute host path to `process.js`.
 */
export declare function resolveDefaultPtcProcessPath(options?: ResolvePtcProcessOptions): string;
/**
 * Validate that a candidate PTC worker bundle contains the expected entry
 * symbols (`openInheritedControlChannel` and `runNodeMain`).
 *
 * @param bytes - bundle contents.
 * @param sourcePath - path used in error diagnostics.
 */
export declare function validatePtcProcessBundle(bytes: Buffer | string, sourcePath: string): void;
/**
 * Build the distro-side `sh -c` script that atomically stages a PTC asset into
 * `$HOME/.cache/dsh-wsl/ptc/<category>/<digest>/<fileName>` with symlink guards
 * and sha256 verification before moving it into place.
 *
 * @param category - asset subdirectory (`"process"` or `"launcher"`).
 * @param fileName - basename inside the digest directory.
 * @param digest - lowercase 64-char hex sha256 digest.
 * @returns shell script expecting asset bytes on stdin and printing the final path.
 */
export declare function ptcAssetCacheScript(category: "process" | "launcher", fileName: string, digest: string): string;
/** Shared staging options for PTC assets. */
export interface StagePtcAssetOptions {
    /** Target WSL distro name (empty uses WSL default). */
    distro: string;
    /** `wsl.exe` path or `.mjs` test fake. */
    wslPath?: string;
    /** Cancellation signal. */
    signal?: AbortSignal;
    /** Injectable distro copy runner (tests substitute). */
    copy?: (script: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;
}
/** Options for {@link stagePtcProcess}. */
export interface StagePtcProcessOptions extends StagePtcAssetOptions {
    /** Optional explicit host path to `process.js`. */
    bootstrapPath?: string;
    /** Additional resolution anchors forwarded to {@link resolveDefaultPtcProcessPath}. */
    searchAnchors?: readonly string[];
    /** Injectable host reader (tests substitute). */
    readSource?: (path: string) => Promise<Buffer>;
}
/**
* Deploy `@deepseek-ai/dsh-ptc-runtime-node/process` (`lib/process.js`) into
 * `$HOME/.cache/dsh-wsl/ptc/process/<sha256>/process.mjs` inside the distro.
 * The `.mjs` extension matters: the cache directory has no `package.json`,
 * so a `.js` name would make Node re-detect the module format on every start
 * and print a `MODULE_TYPELESS_PACKAGE_JSON` warning into the worker's output.
 *
 * @param options - distro, transport, optional override path, and test seams.
 * @returns staged Linux path inside the distro.
 */
export declare function stagePtcProcess(options: StagePtcProcessOptions): Promise<string>;
/**
 * Deploy `WSL_PTC_LAUNCHER_SOURCE` into
 * `$HOME/.cache/dsh-wsl/ptc/launcher/<sha256>/launcher.mjs` inside the distro.
 *
 * @param options - distro, transport, and optional test seams.
 * @returns staged Linux path inside the distro.
 */
export declare function stagePtcLauncher(options: StagePtcAssetOptions): Promise<string>;
