/**
 * Scoped `subprocess` provider for the Layer B WSL LSP isolation group.
 *
 * The upstream `@deepseek-ai/dsh-lsp-stdio` provider launches each configured
 * language server through `ctx.subprocess.resolveExecutable()` and
 * `ctx.subprocess.spawn()`. This adapter keeps that contract inside the
 * distro:
 *
 * - Executables are validated as POSIX absolute paths or bare PATH names and
 *   resolved inside the distro, never on the Windows host.
 * - `spawn()` accepts only the piped stdin/stdout plus collected stderr shape
 *   the LSP provider asks for, derives the distro and Linux cwd from the WSL
 *   UNC `cwd` returned by the sibling `lsp-fs-wsl` adapter, and launches
 *   `wsl.exe -d <distro> --cd <cwd> --exec bwrap ... -- <command> args` under
 *   the plugin's read-only bwrap profile (private writable `/tmp`).
 * - Explicit env entries are forwarded through `WSLENV`; the host PATH and
 *   credential-shaped ambient variables never enter the distro process.
 * - Anything outside this shape fails closed with a subprocess error.
 *
 * @module dsh-plugin-wsl-env/lsp-subprocess-wsl
 */
import { spawn as nodeSpawn } from "node:child_process";
import z from "@deepseek-ai/schemastery";
import type { SubprocessHandle, SubprocessSpawnSpec, SubprocessTerminalEnvironment } from "@deepseek-ai/dsh-subprocess";
import type { Context } from "@deepseek-ai/cordis";
import { type BwrapDenyMasks } from "./bwrap.js";
import { type ResolvedWslLspConfinement } from "./lsp-confinement.js";
/** Loader row identity. */
export declare const name = "lsp-subprocess-wsl";
/** No eager service reads; the adapter only serves lsp-stdio in its isolate group. */
export declare const inject: string[];
/** @param ctx - isolated preset context. @param config - wsl.exe path. */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    wslPath: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    wslPath: z<string, string, "defined">;
}>>, "plain">;
/** Configuration slice this row reads. */
export interface WslLspSubprocessConfig {
    wslPath: string;
}
/** Optional confinement options mirrored into the LSP bwrap profile. */
export interface WslLspConfinementOptions {
    readonly maskWindowsDrive?: boolean;
    readonly unshareNet?: boolean;
    readonly denyMasks?: BwrapDenyMasks;
    readonly socketMasks?: readonly string[];
    readonly maskInterop?: boolean;
}
/** Validate a configured language-server command without resolving it on the host. */
export declare function validateWslLspCommand(command: unknown): string;
/** Fully built host-side launch request for one WSL language server. */
export interface WslLspLaunch {
    readonly file: string;
    readonly args: string[];
    readonly env: NodeJS.ProcessEnv;
    readonly cwd: string;
    readonly distro: string;
    readonly linuxCwd: string;
    readonly mode: "read-only";
}
/**
 * Build the `wsl.exe` argv, environment, and working directory for one LSP
 * language-server launch. Pure and exported for unit tests.
 */
export declare function buildWslLspLaunch(config: WslLspSubprocessConfig, spec: SubprocessSpawnSpec, allowedCommands: ReadonlySet<string>, confinement?: WslLspConfinementOptions): WslLspLaunch;
/** Subprocess provider subset serving the isolated WSL LSP group. */
export declare class WslLspSubprocess {
    private readonly ctx;
    private readonly config;
    private readonly allowedCommands;
    /** Test hook: replace the host-side process spawn (production uses node:child_process). */
    spawnImpl: typeof nodeSpawn;
    /** Test hook: override the in-distro `denyReads` probe runner. */
    probeDenyReads?: (argv: string[]) => Promise<string>;
    /** Test hook: override the in-distro `socketIsolation` probe runner. */
    probeSockets?: (argv: string[]) => Promise<string>;
    constructor(ctx: Context, config: WslLspSubprocessConfig);
    private environmentPolicy;
    /** Asynchronously probe and cache LSP confinement masks for `distro`. */
    prepareConfinement(distro: string, signal?: AbortSignal): Promise<ResolvedWslLspConfinement>;
    resolveExecutable(command: string, _env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>;
    terminalEnvironment(_signal?: AbortSignal): Promise<SubprocessTerminalEnvironment>;
    spawn(spec: SubprocessSpawnSpec): SubprocessHandle;
    spawnTerminal(): Promise<never>;
}
/** Cordis row apply. */
export declare function apply(ctx: Context, config: WslLspSubprocessConfig): void;
export default class WslLspSubprocessRow {
    static Config: z<Schemastery.ObjectS<NoInfer<{
        wslPath: z<string, string, "defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        wslPath: z<string, string, "defined">;
    }>>, "plain">;
    constructor(ctx: Context, config: WslLspSubprocessConfig);
}
