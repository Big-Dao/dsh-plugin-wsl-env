/**
 * Peer-free multiplexed in-distro file watcher and adaptive polling fallback
 * for Layer B (`WslRoutingFileSystem.watch`).
 *
 * Layer B remote-workspace UI surfaces observe files and directories through
 * the root `ctx.fs.watch()`. Polling through the exec-host daemon costs
 * multiple RPCs per second and occupies worker threads. When possible this
 * module runs one shared Node/Electron `fs.watch` event hub process per WSL
 * distro, multiplexing refcounted directory handles across all active watches
 * with leading + coalesced trailing invalidations and zero steady-state daemon
 * RPCs. Whenever the hub cannot arm (missing parent, inotify limit, missing
 * runtime, or test fakes), callers fall back to {@link startAdaptiveRemotePoll}
 * over a single-RPC remote fingerprint.
 *
 * This is a TypeScript source built to `lib/remote-watch.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/remote-watch
 */
import type { ChildProcess } from "node:child_process";
/** Prepared in-distro Node or Electron runtime reused by the watch hub. */
export interface WslWatchRuntime {
    readonly nodeBinary: string;
    readonly runtimePrefix: readonly string[];
}
/** Remember a verified Node/Electron runtime for `(wslPath, distro)`. */
export declare function rememberWslWatchRuntime(wslPath: string, distro: string, runtime: WslWatchRuntime): void;
/** Retrieve the cached watch runtime for `(wslPath, distro)`, if any. */
export declare function getCachedWslWatchRuntime(wslPath: string, distro: string): WslWatchRuntime | undefined;
/** Clear cached watch runtimes (tests). */
export declare function resetWslWatchRuntimeCache(): void;
/**
 * Self-contained CommonJS program run inside the distro by
 * {@link WslRemoteWatchHub}. Speaks newline-delimited JSON over stdio:
 *   - Host -> child: `add` (`{op, id, path, kind}`), `remove` (`{op, id}`), `shutdown`
 *   - Child -> host: `hello` (`{type, pid}`), `ready`, `change`, `error`, `hb`
 *
 * Uses one refcounted `fs.watch` handle per unique directory. Directory watches
 * observe direct entries and also best-effort watch the parent directory so
 * delete/recreate swaps re-attach the primary handle to the new inode.
 */
export declare function remoteWatchScript(options?: {
    coalesceMs?: number;
    heartbeatMs?: number;
}): string;
/** Build the command and argv used to launch one distro watch hub. */
export declare function buildRemoteWatchSpawn(options: {
    readonly wslPath: string;
    readonly distro: string;
    readonly runtime?: WslWatchRuntime | undefined;
    readonly script?: string | undefined;
}): {
    command: string;
    args: string[];
};
/** Options for {@link WslRemoteWatchHub}. */
export interface RemoteWatchHubOptions {
    readonly wslPath: string;
    readonly distro: string;
    readonly runtime?: WslWatchRuntime | undefined;
    readonly coalesceMs?: number | undefined;
    readonly heartbeatMs?: number | undefined;
    readonly startTimeoutMs?: number | undefined;
    readonly idleShutdownMs?: number | undefined;
    readonly closeGraceMs?: number | undefined;
    readonly spawn?: ((command: string, args: string[]) => ChildProcess) | undefined;
}
/** One subscription registered on a {@link WslRemoteWatchHub} or {@link WslRemoteWatchPool}. */
export interface RemoteWatchRequest {
    readonly linuxPath: string;
    readonly kind: "file" | "directory";
    readonly onChange: () => void;
    readonly onError: (error: Error) => void;
    /** Aborts and disposes the subscription both while arming and after it is armed. */
    readonly signal: AbortSignal;
}
/**
 * One multiplexed in-distro Node `fs.watch` child process serving any number
 * of file and directory subscriptions for a single WSL distro.
 */
export declare class WslRemoteWatchHub {
    private readonly options;
    private readonly script;
    private readonly startTimeoutMs;
    private readonly idleShutdownMs;
    private readonly closeGraceMs;
    private readonly doSpawn;
    private child;
    private startPromise;
    private startResolve;
    private startReject;
    private startTimer;
    private lines;
    private readonly subs;
    private readonly pendingAdds;
    private startWaiters;
    private nextId;
    private idleTimer;
    private stderrTail;
    private childReady;
    private closing;
    constructor(options: RemoteWatchHubOptions);
    private describe;
    private clearIdleTimer;
    private scheduleIdleShutdown;
    private sendLine;
    private handleChildGone;
    private handleMessage;
    private ensureStarted;
    private awaitStartWithAbort;
    /** Arm one file or directory watch on this distro's shared hub process. */
    watch(request: RemoteWatchRequest): Promise<() => Promise<void>>;
    /** Stop the hub process gracefully, escalating to `kill()` after `closeGraceMs`. */
    close(): Promise<void>;
}
/** Shared defaults for {@link WslRemoteWatchPool}. */
export interface RemoteWatchPoolDefaults {
    readonly coalesceMs?: number | undefined;
    readonly heartbeatMs?: number | undefined;
    readonly startTimeoutMs?: number | undefined;
    readonly idleShutdownMs?: number | undefined;
    readonly closeGraceMs?: number | undefined;
    readonly spawn?: ((command: string, args: string[]) => ChildProcess) | undefined;
}
/** Pool owning at most one {@link WslRemoteWatchHub} per `(wslPath, distro)`. */
export declare class WslRemoteWatchPool {
    private readonly defaults;
    private readonly hubs;
    constructor(defaults?: RemoteWatchPoolDefaults);
    /** Watch one remote path on the hub serving `(wslPath, distro)`. */
    watch(request: RemoteWatchRequest & {
        readonly wslPath: string;
        readonly distro: string;
        readonly runtime?: WslWatchRuntime | undefined;
    }): Promise<() => Promise<void>>;
    /** Close every active hub and clear the pool. */
    dispose(): Promise<void>;
}
/** Idle backoff schedule used by the single-RPC polling fallback. */
export declare const REMOTE_WATCH_POLL_STEPS_MS: readonly [1000, 2000, 4000, 5000];
/** Error backoff schedule used by the single-RPC polling fallback. */
export declare const REMOTE_WATCH_ERROR_STEPS_MS: readonly [2000, 4000, 8000, 15000];
/**
 * Non-overlapping single-RPC polling fallback with idle and error backoff.
 * Registers exactly one `{ once: true }` abort listener on `signal` and
 * removes it on disposal.
 */
export declare function startAdaptiveRemotePoll(options: {
    readonly probe: (signal: AbortSignal) => Promise<string>;
    readonly initial: string;
    readonly onChange: () => void;
    readonly onError: (error: unknown) => void;
    readonly signal: AbortSignal;
    readonly pollStepsMs?: readonly number[] | undefined;
    readonly errorStepsMs?: readonly number[] | undefined;
    readonly pollTimeoutMs?: number | undefined;
}): () => Promise<void>;
