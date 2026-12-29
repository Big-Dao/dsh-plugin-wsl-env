/**
 * Official `ExecHostTransport` implementation for WSL distros: prepares the
 * Node or Linux Electron runtime, stages the daemon and bwrap scope shim,
 * resolves ripgrep and sandbox masks (writable roots, socket/deny masks,
 * auto-discovered registered workspaces, allowDevices, readonly subpaths and
 * the read-only environment cache guard), wraps the daemon in `bwrap` and an
 * optional systemd user scope, and supervises channel teardown with graceful
 * EOF → SIGTERM → SIGKILL escalation and scope stop.
 *
 * This is a TypeScript source built to `lib/environment-transport.js`; edit
 * THIS file and run `pnpm run build` — the artifact under `lib/` is generated,
 * and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-transport
 */
import { spawn, type ChildProcess } from "node:child_process";
import type { ExecHostChannel, ExecHostTransport } from "@deepseek-ai/dsh-exec-host";
import { type AllowedDeviceName, type BwrapDenyMasks } from "./bwrap.js";
import { type SessionLimits } from "./session-scope.js";
import { type SocketIsolation } from "./socket-isolation.js";
import { type DaemonRuntime } from "./environment-electron-runtime.js";
import { type RuntimePreparationEvent } from "./environment-diagnostics.js";
export declare const DEFAULT_KILL_GRACE_MS = 2000;
/** Subset of `ChildProcess` required by {@link WslEnvironmentTransportOptions.spawnProcess}. */
export type SpawnedDaemonProcess = Pick<ChildProcess, "stdin" | "stdout" | "stderr" | "kill" | "on">;
/** Configuration & injectable seams for {@link createWslEnvironmentTransport}. */
export interface WslEnvironmentTransportOptions {
    /** Target WSL distro name (empty selects WSL default). */
    distro: string;
    /** Path to `wsl.exe` or `.mjs` fake. */
    wslPath?: string;
    /** WSL-native working directory inside the distro (Linux or same-distro UNC); defaults to distro home. */
    cwd?: string;
    /** Whether to wrap the daemon in `bwrap`; fail-closed when true. Default true. */
    sandbox?: boolean;
    /** Sandbox mode; defaults to `"workspace-write"`. `"danger-full-access"` skips `bwrap`. */
    sandboxMode?: "workspace-write" | "read-only" | "danger-full-access";
    /** WSL-native workspace root to bind read-write under `workspace-write`; defaults to `cwd` or home. */
    workspaceRoot?: string;
    /** Session systemd user scope stance: `"auto"` (default), `true` (require), or `false`. */
    sessionSandbox?: boolean | "auto";
    /** Optional cgroup bounds applied when spawning under systemd scope. */
    sessionLimits?: SessionLimits;
    /** WSL interop visibility (`visible`, `masked`, `disabled`); unset or `visible` leaves `/mnt` untouched. */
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
     * Per-distro overrides of `writableRoots`: a distro named here binds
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
    /** Allowlisted device names (`allowDevices`) to verify and pass through the daemon profile. */
    allowDevices?: readonly AllowedDeviceName[];
    /** Receives diagnostics for skipped `allowDevices` entries (never fatal). */
    onDiagnostic?: (message: string) => void;
    /** Daemon runtime: official Node (default) or Linux Electron's matching Node mode. */
    daemonRuntime?: DaemonRuntime;
    /** Preinstalled Electron binary inside distro; empty provisions the pinned release. */
    electronPath?: string;
    /** Electron release to provision; empty follows the Host Electron version. */
    electronVersion?: string;
    /** Explicit archive SHA-256 for a non-pinned Electron release. */
    electronSha256?: string;
    /** Release download base; default GitHub Electron releases. */
    electronSource?: string;
    /** Expected Host V8 build (tests override; defaults to process.versions.v8). */
    hostV8?: string;
    /** Node binary inside distro; defaults to `"node"`. */
    nodePath?: string;
    /** Install the pinned managed Node when the distro Node is missing/unsupported; default true. */
    bootstrapNode?: boolean;
    /** HTTPS distribution base for the managed Node; default `https://nodejs.org/dist`. */
    nodeSource?: string;
    /** Allow installing missing Electron system packages / ZIP extractor as distro root via `wsl.exe -u root`; default false. */
    autoInstallSystemLibs?: boolean;
    /** Host path to `daemon.js`; resolves peer export when omitted. Must carry a protocol banner with a positive major. */
    daemonPath?: string;
    /** Optional explicit ripgrep binary path/command inside distro (`""` auto-probes `rg`). */
    ripgrepPath?: string;
    /** Install the pinned ripgrep package when no compatible system `rg` exists; default true. */
    bootstrapRipgrep?: boolean;
    /** npm registry base for the pinned ripgrep package; defaults to the public npm registry. */
    ripgrepSource?: string;
    /** Additional grace (ms) added to `context.killGraceMs` before forcing SIGKILL. */
    killGraceMs?: number;
    /** Override daemon staging (tests). */
    stageDaemon?: (signal?: AbortSignal) => Promise<string>;
    /** Override managed-Node resolution (tests); returns the Node path to launch. */
    ensureNode?: (signal?: AbortSignal) => Promise<string>;
    /** Override Electron runtime verification/provision (tests); returns the Electron path. */
    ensureElectron?: (signal?: AbortSignal) => Promise<string>;
    /** Override automatic installation of missing Linux shared libraries (tests). */
    repairDependencies?: (signal?: AbortSignal) => Promise<void>;
    /** Progress reporter for managed Electron runtime checks/downloads. */
    onRuntimeProgress?: (event: RuntimePreparationEvent) => void;
    /** Override ripgrep lookup (tests). */
    resolveRipgrep?: (signal?: AbortSignal) => Promise<string | undefined>;
    /** Override bwrap usability probe (tests). */
    checkBwrap?: (signal?: AbortSignal) => Promise<boolean>;
    /**
     * Override the physical directory check (tests). It replaces the check for
     * the workspace root and for every effective writable root; the default runs
     * `ensureWritableRoots` once over the whole list.
     */
    checkWorkspaceRoot?: (root: string, signal?: AbortSignal) => Promise<void>;
    /** Override systemd scope probe runner (tests). */
    probeScope?: (argv: string[]) => Promise<string>;
    /** Override bwrap scope-shim staging (tests); returns the directory to put first on the daemon's PATH. */
    stageBwrapShim?: (signal?: AbortSignal) => Promise<string>;
    /** Override socket isolation probe runner (tests). */
    probeSockets?: (argv: string[]) => Promise<string>;
    /** Override allowDevices probe runner (tests). */
    probeAllowDevices?: (argv: string[]) => Promise<string>;
    /** Official remote-workspace placeholder store; only scanned when defined (never reads host `~/.dsh` in unit tests). */
    remoteWorkspaceStore?: string;
    /** Override registered Layer B workspace discovery (tests). */
    discoverRegisteredWorkspaces?: (signal?: AbortSignal) => Promise<readonly string[]>;
    /** Override physical-directory filter probe for auto-discovered Layer B workspaces (tests). */
    probeAutoWorkspaceRoots?: (argv: string[]) => Promise<string>;
    /** Notified whenever a daemon channel opens so the owner can track live bound roots and idle-recycle (#189). */
    onChannelOpen?: (info: {
        readonly channel: ExecHostChannel;
        readonly distro: string;
        readonly confined: boolean;
        readonly sandboxMode: string;
        readonly workspaceRoot: string;
        readonly boundRoots: readonly string[];
    }) => void;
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
/** Resolved daemon binary and optional launch-env prefix after runtime preparation. */
export interface PreparedWslEnvironmentRuntime {
    /** Official Node or Linux Electron Node-mode executable to launch inside the distro. */
    readonly nodeBinary: string;
    /** Leading environment assignments for the daemon child. */
    readonly runtimePrefix: readonly string[];
}
/**
 * Prepare the daemon runtime for one distro, publishing progress events for the
 * remote-workspace flow. This is the runtime half of the transport's `open`, called
 * separately when the wizard prepares a host before creating a Session: the
 * first managed Electron provision can outlast the exec-host connection
 * deadline, and aborting it would discard the download.
 *
 * @param options - runtime-related transport options and test seams.
 * @param signal - cancellation for this preparation.
 * @returns the runtime binary and the env prefix preparing it requires.
 */
export declare function prepareWslEnvironmentRuntime(options: WslEnvironmentTransportOptions, signal?: AbortSignal): Promise<PreparedWslEnvironmentRuntime>;
/**
 * Default scope stop helper: spawns `wsl.exe ... --exec systemctl --user stop <unit>.scope`
 * fire-and-forget, swallowing spawn errors. Both the child and its watchdog
 * timer are `unref()`ed so a hung `systemctl stop` never keeps the Host process
 * alive, and the timer kills the stopper after `timeoutMs` (default 8s).
 *
 * @param options - wsl path, distro and bare unit name.
 * @param deps - optional spawn and timeout seams (tests).
 */
export declare function defaultStopScope({ wslPath, distro, unit }: {
    wslPath: string;
    distro: string;
    unit: string;
}, deps?: {
    spawn?: typeof spawn;
    timeoutMs?: number;
}): void;
/**
 * Validate the operator's `readonlySubpaths` for one profile: each must be
 * a physical-looking absolute Linux path inside the workspace or a writable
 * grant. A subpath elsewhere would either be refused by bwrap (missing
 * source) or mean nothing (already read-only under `/`), so it is rejected
 * before any process starts.
 *
 * @param subpaths - the configured entries.
 * @param writableRoots - the workspace root and the effective grants.
 * @returns normalized subpaths, deduplicated, in configured order.
 * @throws {Error} naming the first entry that is not a subpath of a writable root.
 */
export declare function resolveReadonlySubpaths(subpaths: readonly string[] | undefined, writableRoots: readonly string[]): string[];
/**
 * The plugin's environment cache (`~/.cache/dsh-wsl/environment`: the staged
 * daemon, the bwrap scope shim and the managed Node/Electron runtimes)
 * whenever a writable bind of this profile covers it. Under `workspace-write`
 * a grant of `~` or `~/.cache` — or a workspace that is the home directory —
 * would otherwise let any confined command, and any unconfined single-shot
 * call inside this profile, replace the cached daemon or shim and with it the
 * isolation of every later command. The outer profile re-binds that
 * directory read-only after the writable binds; a nested bwrap cannot gain
 * write access to it again, and the daemon stages or refreshes the cache
 * before the profile starts, never through it.
 *
 * A workspace outside `$HOME` with no grant covering the cache needs nothing:
 * the cache is already read-only under `--ro-bind / /`. The directory is
 * derived from the plugin's own staged paths (it exists by the time the
 * profile is built) rather than from a home probe, so no extra WSL call is
 * made and a custom `daemonPath` outside the cache adds no bind.
 *
 * @param options - the workspace root, the effective grants and the plugin's staged paths.
 * @returns zero or one directory to re-bind read-only.
 */
export declare function environmentCacheReadonlySubpaths(options: {
    workspaceRoot: string;
    writableRoots: readonly string[];
    pluginPaths: readonly (string | undefined)[];
}): string[];
/**
 * Create an official `ExecHostTransport` that runs `@deepseek-ai/dsh-exec-host/daemon.js`
 * inside a WSL distro over stdio, wrapped in `bwrap` and (when usable/enabled)
 * a transient systemd user scope with `sessionLimits` and `killGraceMs` escalation.
 *
 * @param options - transport configuration and optional test seams.
 * @returns `ExecHostTransport` ready to pass to `ctx.execHosts.register`.
 */
export declare function createWslEnvironmentTransport(options: WslEnvironmentTransportOptions): ExecHostTransport;
