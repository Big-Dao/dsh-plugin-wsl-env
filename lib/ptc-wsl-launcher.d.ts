/**
 * Peer-free binary framing protocol and self-contained Linux launcher for
 * running DSH's PTC child worker (`@deepseek-ai/dsh-ptc-runtime-node/process`)
 * inside a WSL distro with inherited fd 7 control traffic multiplexed over
 * `wsl.exe` stdin/stdout.
 *
 * `wsl.exe` forwards only fd 0/1/2, not fd 7 (`DSH_SUBPROCESS_CONTROL=pipe`).
 * The launcher executes INSIDE WSL, opens fd 7 on the child process (directly
 * or through `bwrap`), and frames stdout, stderr, fd 7 control traffic, exit
 * status, and spawn errors over the single stdio pipe.
 *
 * This is a TypeScript source built to `lib/ptc-wsl-launcher.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/ptc-wsl-launcher
 */
/** Leading 8-byte protocol banner emitted on launcher stdout before any frame. */
export declare const PTC_BRIDGE_MAGIC = "DSHPTC1\n";
/** Inherited control descriptor expected by `@deepseek-ai/dsh-subprocess/control`. */
export declare const PTC_CONTROL_FD = 7;
/** Environment marker telling `openInheritedControlChannel()` to adopt fd 7. */
export declare const PTC_CONTROL_ENV = "DSH_SUBPROCESS_CONTROL";
/** Fixed header size: 1 byte frame type + 4 byte big-endian payload length. */
export declare const PTC_FRAME_HEADER_BYTES = 5;
/** Hard upper bound on a single framed payload. */
export declare const MAX_PTC_FRAME_BYTES: number;
/** Maximum payload bytes per Host -> Child control frame write. */
export declare const PTC_WRITE_CHUNK_BYTES: number;
/** Child -> Host frame types. */
export declare const FRAME_STDOUT = 1;
export declare const FRAME_STDERR = 2;
export declare const FRAME_CONTROL = 3;
export declare const FRAME_CONTROL_EOF = 4;
export declare const FRAME_EXIT = 5;
export declare const FRAME_SPAWN_ERROR = 6;
/** Host -> Child frame types. */
export declare const FRAME_HOST_CONTROL = 16;
export declare const FRAME_HOST_CONTROL_END = 17;
export declare const FRAME_HOST_TERMINATE = 18;
/**
 * Encode one binary frame (`[type: uint8][length: uint32BE][payload]`).
 *
 * @param type - frame type byte.
 * @param payload - optional frame body bytes.
 * @param maxFrameBytes - payload byte limit (defaults to {@link MAX_PTC_FRAME_BYTES}).
 * @returns contiguous frame buffer.
 */
export declare function encodePtcFrame(type: number, payload?: Uint8Array, maxFrameBytes?: number): Buffer;
/** Options for {@link createPtcFrameDecoder}. */
export interface PtcFrameDecoderOptions {
    /** Called synchronously for each complete validated frame. */
    onFrame: (type: number, payload: Buffer) => void;
    /** Called once on malformed length or truncated EOF. */
    onError: (error: Error) => void;
    /** Upper bound for payload size (defaults to {@link MAX_PTC_FRAME_BYTES}). */
    maxFrameBytes?: number;
}
/** Stateful streaming decoder for `[type: u8][len: u32be][payload]` frames. */
export interface PtcFrameDecoder {
    /** Feed an arbitrary chunk of bytes into the decoder. */
    push: (chunk: Uint8Array) => void;
    /** Signal stream end; reports an error if partial header or payload bytes remain. */
    end: () => void;
}
/**
 * Build a streaming frame decoder tolerant of arbitrary chunk splits.
 *
 * @param options - frame handler, error handler, and optional size ceiling.
 * @returns decoder accepting `push(chunk)` and `end()`.
 */
export declare function createPtcFrameDecoder(options: PtcFrameDecoderOptions): PtcFrameDecoder;
/**
 * Ensure a `bwrap ... -- <program>` argv sets `DSH_SUBPROCESS_CONTROL=pipe`
 * inside the sandbox namespace so the child worker adopts fd 7 even when
 * `bwrap` runs with cleared/minimal environment options.
 *
 * Non-`bwrap` argv arrays and argv arrays that already declare `--setenv
 * DSH_SUBPROCESS_CONTROL ...` before `--` are returned as shallow copies.
 *
 * @param argv - candidate child argv executed inside WSL.
 * @returns normalized argv copy.
 */
export declare function injectBwrapControlEnv(argv: readonly string[]): string[];
/**
 * Self-contained zero-dependency Linux ESM launcher staged into
 * `$HOME/.cache/dsh-wsl/ptc/launcher/<sha256>/launcher.mjs`.
 *
 * Uses only `node:child_process`, `node:buffer`, and `node:path`.
 */
export declare const WSL_PTC_LAUNCHER_SOURCE: string;
/** Lowercase hex SHA-256 digest of {@link WSL_PTC_LAUNCHER_SOURCE}. */
export declare const WSL_PTC_LAUNCHER_DIGEST: string;
