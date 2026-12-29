/**
 * Scoped `fs` provider for the Layer B WSL LSP isolation group.
 *
 * The upstream `@deepseek-ai/dsh-lsp-stdio` provider reads source files and
 * canonicalizes workspaces through `ctx.fs`, and launches language servers
 * through `ctx.subprocess`; both must serve the same execution world. This
 * adapter is mounted only inside the `wsl-exec-host` preset's isolated LSP
 * group, so the root filesystem service stays untouched:
 *
 * - A remote-workspace placeholder root (or a file below it) maps to the WSL
 *   host and Linux path recorded in its marker.
 * - Targets are identified by their `\\wsl.localhost\<distro>\...` key so the
 *   sibling subprocess adapter can select the same distro for a language
 *   server process; file URIs and process paths use the distro's POSIX form.
 * - Reads go through `WslRemoteWorkspaceFiles` (exec-host daemon, read-only,
 *   physical workspace containment); writes are not implemented because LSP
 *   queries are read-only.
 * - Non-WSL hosts, unreadable markers, and paths outside any known workspace
 *   fail closed instead of falling back to the Windows filesystem.
 *
 * @module dsh-plugin-wsl-env/lsp-fs-wsl
 */
import z from "@deepseek-ai/schemastery";
import type { FileSystem, FsInfo, FsTarget } from "@deepseek-ai/dsh-fs";
import type { Context } from "@deepseek-ai/cordis";
import { type RemoteWorkspaceMarker } from "./remote-workspace-files.js";
/** Loader row identity. */
export declare const name = "lsp-fs-wsl";
/** Optional services read lazily: execHosts, exec-host registry; no eager injections. */
export declare const inject: string[];
/** @param ctx - isolated preset context. @param config - remote placeholder store. */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, "plain">;
/** Configuration slice this row reads. */
export interface WslLspFsConfig {
    remoteWorkspaceStore: string;
}
/** Build a POSIX `file:` URI independent of the harness host's platform. */
export declare function linuxFileUrl(linuxPath: string): string;
/**
 * FileSystem subset consumed by `@deepseek-ai/dsh-lsp-stdio`. It deliberately
 * omits write operations: the LSP tool is read-only.
 */
export declare class WslLspFileSystem {
    private readonly ctx;
    private readonly config;
    private readonly roots;
    private readonly clients;
    /** Test hook: override the in-distro `denyReads` probe runner. */
    probeDenyReads?: (argv: string[]) => Promise<string>;
    /** Test hook: override the in-distro `socketIsolation` probe runner. */
    probeSockets?: (argv: string[]) => Promise<string>;
    constructor(ctx: Context, config: WslLspFsConfig);
    private serviceOf;
    private ensureConfinement;
    private assertNotDenied;
    private registerRoot;
    private mapLocal;
    private recordForLinuxPath;
    private targetFor;
    private linuxOf;
    private clientFor;
    private resolveLocation;
    resolve(path: string, opts?: {
        cwd?: string;
        signal?: AbortSignal;
    }): Promise<FsTarget>;
    processPath(target: FsTarget): string;
    fileUrl(target: FsTarget): string;
    contains(parent: FsTarget, child: FsTarget): boolean;
    stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined>;
    streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>>;
    readText(): Promise<string>;
    readBytes(): Promise<Uint8Array>;
    writeText(): Promise<never>;
}
/** Cast helper: only the seam methods used by lsp-stdio are implemented. */
export declare function createWslLspFileSystem(ctx: Context, config: WslLspFsConfig): FileSystem;
/** Cordis row apply. */
export declare function apply(ctx: Context, config: WslLspFsConfig): void;
export default class WslLspFsRow {
    static Config: z<Schemastery.ObjectS<NoInfer<{
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, "plain">;
    constructor(ctx: Context, config: WslLspFsConfig);
}
/** Marker type re-export keeps the structural contract visible to tests. */
export type { RemoteWorkspaceMarker };
