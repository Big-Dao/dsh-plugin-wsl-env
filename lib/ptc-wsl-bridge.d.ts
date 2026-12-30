/**
 * Peer-free Host-side multiplexing bridge for `WSL_PTC_LAUNCHER_SOURCE` plus
 * the ref-counted active marker read by `run-code-guard`, `wsl-doctor-tool`,
 * and `cwd-prompt`.
 *
 * This is a TypeScript source built to `lib/ptc-wsl-bridge.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/ptc-wsl-bridge
 */
import { Duplex, PassThrough } from "node:stream";
/** Process exit status delivered over `FRAME_EXIT`. */
export interface WslPtcSubprocessOutcome {
    readonly exitCode: number | null;
    readonly signal: string | null;
}
/** Minimal `SubprocessHandle` slice consumed by upstream `NodePtcRuntime`. */
export interface WslPtcSubprocessHandle {
    readonly stdout: PassThrough;
    readonly stderr: PassThrough;
    readonly control: Duplex;
    readonly done: Promise<WslPtcSubprocessOutcome>;
    terminate(): void;
    waitForExit(): Promise<boolean>;
}
/** Minimal spawned-process contract for tests and `node:child_process`. */
export interface WslPtcBridgeChild {
    readonly stdin: NodeJS.WritableStream | null;
    readonly stdout: NodeJS.ReadableStream | null;
    readonly stderr: NodeJS.ReadableStream | null;
    kill: (signal?: NodeJS.Signals | number) => boolean;
    on: (event: string, listener: (...args: unknown[]) => void) => unknown;
    once: (event: string, listener: (...args: unknown[]) => void) => unknown;
}
/** Options for {@link spawnWslPtcBridgeProcess}. */
export interface SpawnWslPtcBridgeOptions {
    /** `wsl.exe` path or `.mjs` fake script path. */
    wslPath: string;
    /** Target WSL distro name. */
    distro: string;
    /** Linux absolute working directory passed via `--cd`. */
    linuxCwd: string;
    /** Linux Node executable path used to start the launcher. */
    linuxNodePath: string;
    /** Staged Linux path to `launcher.mjs`. */
    stagedLauncherPath: string;
    /** Child argv passed verbatim after `--` (`bwrap ...` or `node ...`). */
    childArgv: readonly string[];
    /** Termination grace period in ms (defaults to `3000`). */
    graceMs?: number;
    /** Maximum framed payload size in bytes. */
    maxFrameBytes?: number;
    /** Optional Windows cwd for `wsl.exe` itself. */
    hostCwd?: string;
    /** Test seam replacing `child_process.spawn`. */
    spawnProcess?: (command: string, args: readonly string[], options: {
        cwd?: string;
        windowsHide: boolean;
        env: NodeJS.ProcessEnv;
        stdio: ["pipe", "pipe", "pipe"];
    }) => WslPtcBridgeChild;
}
/**
 * Spawn `WSL_PTC_LAUNCHER_SOURCE` inside WSL and expose the multiplexed
 * `stdout`, `stderr`, `control` (fd 7), and lifecycle handle expected by
 * upstream `NodePtcRuntime`.
 *
 * @param options - distro target, launcher path, child argv, and optional seams.
 * @returns live subprocess handle.
 */
export declare function spawnWslPtcBridgeProcess(options: SpawnWslPtcBridgeOptions): WslPtcSubprocessHandle;
/** Shared global symbol tracking active `ptc-runtime-wsl` registrations. */
export declare const WSL_PTC_ACTIVE_SYMBOL: unique symbol;
/**
 * Increment the ref-counted active marker on the composition root so HMR
 * reloads never drop the active state while a replacement row is alive.
 *
 * @param ctx - plugin context or root object.
 * @returns idempotent disposer releasing this registration.
 */
export declare function markWslPtcRuntimeActive(ctx: object): () => void;
/**
 * Check whether at least one `ptc-runtime-wsl` provider is active in this
 * composition root.
 *
 * @param ctx - plugin context or root object.
 * @returns true when WSL PTC execution is active and allowed.
 */
export declare function isWslPtcRuntimeActive(ctx: unknown): boolean;
