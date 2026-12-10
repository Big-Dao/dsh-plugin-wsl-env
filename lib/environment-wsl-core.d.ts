/**
 * Peer-free core for official-compatible `environment-wsl` and
 * `environment-wsl-config` providers (`@deepseek-ai/dsh-environment`).
 *
 * Keeps protocol framing inside `@deepseek-ai/dsh-environment/daemon.js` while
 * contributing what the upstream local/SSH transports explicitly leave out:
 * content-addressed daemon staging in distro cache, distro Node version
 * validation (`^24.22.3 || >=26.13.1`), distro-side `bwrap` confinement
 * (fail-closed), and systemd user scope supervision (`sessionSandbox: "auto"`).
 *
 * This is a TypeScript source built to `lib/environment-wsl-core.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-wsl-core
 */
import { type ChildProcess } from "node:child_process";
import type { EnvironmentTransport } from "@deepseek-ai/dsh-environment";
import { type BwrapDenyMasks } from "./bwrap.js";
import { type SessionLimits } from "./session-scope.js";
import { type SocketIsolation } from "./socket-isolation.js";
/** Upstream `dsh-environment/daemon.js` supported Node versions. */
export declare const DAEMON_NODE_RANGE = "^24.22.3 || >=26.13.1";
export declare const DEFAULT_KILL_GRACE_MS = 2000;
/** Parsed metadata from line 1 of `@deepseek-ai/dsh-environment/daemon.js`. */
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
 * (`// dsh-environment-daemon {...}`). Returns `undefined` when absent or
 * malformed so older/custom daemon bundles stay stageable.
 */
export declare function parseDaemonBanner(source: string | Buffer): EnvironmentDaemonBanner | undefined;
/**
 * Check whether a `node -v` string satisfies `@deepseek-ai/dsh-environment/daemon.js`
 * (`^24.22.3 || >=26.13.1`).
 *
 * @param version - raw stdout from `node -v` (with or without leading `v`).
 * @returns true when the runtime satisfies the daemon requirement.
 */
export declare function isSupportedDaemonNode(version: string): boolean;
/**
 * Build the distro-side `sh -c` script that stages `daemon.js` into the
 * content-addressed user cache inside the distro (`~/.cache/dsh-wsl/environment/p<major>/<sha256>/daemon-<major>.js`
 * for protocol >= 1, or `<sha256>/daemon.js` otherwise), verifies its sha256
 * digest before atomically moving it into place, and prints the resolved
 * Linux path to stdout.
 *
 * @param digest - lowercase 64-char hex sha256 digest of the daemon bundle.
 * @param protocolMajor - optional protocol major from {@link parseDaemonBanner}.
 * @returns shell script expecting daemon bytes on stdin.
 */
export declare function environmentDaemonCacheScript(digest: string, protocolMajor?: number): string;
/**
 * Locate the official `@deepseek-ai/dsh-environment/daemon.js` bundle shipped by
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
 * Deploy `daemon.js` into `~/.cache/dsh-wsl/environment/<sha256>/daemon.js`
 * inside the distro with host+distro sha256 verification. Caches successful
 * staging per `(wslPath, distro, digest)`; failures are forgotten so retries
 * recover immediately.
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
 * Resolve an in-distro ripgrep executable (`rg` by default) to pass as
 * `--ripgrep <path>` to `daemon.js`. Returns `undefined` without throwing when
 * `rg` is missing so `glob`/`grep` degrade gracefully as in `environment-local`.
 */
export declare function resolveDistroRipgrep(options: ResolveRipgrepOptions): Promise<string | undefined>;
/** Subset of `ChildProcess` required by {@link WslEnvironmentTransportOptions.spawnProcess}. */
export type SpawnedDaemonProcess = Pick<ChildProcess, "stdin" | "stdout" | "stderr" | "kill" | "on">;
/** Configuration & injectable seams for {@link createWslEnvironmentTransport}. */
export interface WslEnvironmentTransportOptions {
    /** Target WSL distro name (empty selects WSL default). */
    distro: string;
    /** Path to `wsl.exe` or `.mjs` fake. */
    wslPath?: string;
    /** Working directory inside the distro (Linux or UNC); defaults to distro home. */
    cwd?: string;
    /** Whether to wrap the daemon in `bwrap`; fail-closed when true. Default true. */
    sandbox?: boolean;
    /** Sandbox mode; defaults to `"workspace-write"`. `"danger-full-access"` skips `bwrap`. */
    sandboxMode?: "workspace-write" | "read-only" | "danger-full-access";
    /** Workspace root to bind read-write under `workspace-write`; defaults to `cwd` or home. */
    workspaceRoot?: string;
    /** Session systemd user scope stance: `"auto"` (default), `true` (require), or `false`. */
    sessionSandbox?: boolean | "auto";
    /** Optional cgroup bounds applied when spawning under systemd scope. */
    sessionLimits?: SessionLimits;
    /** Shadow `/mnt` with an empty tmpfs inside `bwrap`. */
    maskWindowsDrive?: boolean;
    /** WSL interop visibility (`visible`, `masked`, `disabled`); overrides `maskWindowsDrive` when set. */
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
    /** Node binary inside distro; defaults to `"node"`. */
    nodePath?: string;
    /** Host path to `daemon.js`; resolves peer export when omitted. */
    daemonPath?: string;
    /** Optional explicit ripgrep binary path/command inside distro (`""` auto-probes `rg`). */
    ripgrepPath?: string;
    /** Additional grace (ms) added to `context.killGraceMs` before forcing SIGKILL. */
    killGraceMs?: number;
    /** Override daemon staging (tests). */
    stageDaemon?: (signal?: AbortSignal) => Promise<string>;
    /** Override Node version check (tests). */
    checkNode?: (signal?: AbortSignal) => Promise<string>;
    /** Override ripgrep lookup (tests). */
    resolveRipgrep?: (signal?: AbortSignal) => Promise<string | undefined>;
    /** Override bwrap usability probe (tests). */
    checkBwrap?: (signal?: AbortSignal) => Promise<boolean>;
    /** Override workspace physical directory check (tests). */
    checkWorkspaceRoot?: (root: string, signal?: AbortSignal) => Promise<void>;
    /** Override systemd scope probe runner (tests). */
    probeScope?: (argv: string[]) => Promise<string>;
    /** Override socket isolation probe runner (tests). */
    probeSockets?: (argv: string[]) => Promise<string>;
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
/**
 * Create an official `EnvironmentTransport` that runs `@deepseek-ai/dsh-environment/daemon.js`
 * inside a WSL distro over stdio, wrapped in `bwrap` and (when usable/enabled)
 * a transient systemd user scope with `sessionLimits` and `killGraceMs` escalation.
 *
 * @param options - transport configuration and optional test seams.
 * @returns `EnvironmentTransport` ready to pass to `ctx.environments.register`.
 */
export declare function createWslEnvironmentTransport(options: WslEnvironmentTransportOptions): EnvironmentTransport;
