/**
 * Map the official remote-workspace placeholder tree to a WSL execution host.
 *
 * Upstream remote workspaces keep an empty local placeholder at
 * `<store>/<id>/<directory>` with metadata in `<store>/<id>.json` naming the
 * execution host and its canonical cwd. UI file surfaces receive local paths
 * under that placeholder; this router recognizes them, validates the marker
 * and translates them into read-only WSL remote file requests.
 *
 * @module dsh-plugin-wsl-env/remote-workspace-files
 */
import type { ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
/** Placeholder store shared with the official remote-workspace entry. */
export declare function defaultRemoteWorkspaceStore(env?: Readonly<Record<string, string | undefined>>, home?: string): string;
/** Previous plugin-local store, still read so already-registered workspaces keep working. */
export declare function legacyRemoteWorkspaceStore(env?: Readonly<Record<string, string | undefined>>, home?: string): string;
/** Empty config means the internal default store; an explicit path overrides it. */
export declare function resolveRemoteWorkspaceStore(configured: string | undefined): string;
/** Why a local path inside the remote workspace store cannot be mapped. */
export type RemoteWorkspaceMarkerErrorCode = "REMOTE_WORKSPACE_UNKNOWN" | "REMOTE_WORKSPACE_INVALID";
/** A local path inside the remote workspace store has no usable marker. */
export declare class RemoteWorkspaceMarkerError extends Error {
    readonly code: RemoteWorkspaceMarkerErrorCode;
    /** @param message - what could not be mapped. @param code - stable failure identity. */
    constructor(message: string, code: RemoteWorkspaceMarkerErrorCode);
}
/** Official remote-workspace metadata stored beside its placeholder directory. */
export interface RemoteWorkspaceMarker {
    readonly host: string;
    readonly cwd: string;
    readonly directory: string;
}
/** One local placeholder path mapped to its WSL execution host path. */
export interface RemoteWorkspaceFileLocation extends RemoteWorkspaceMarker {
    /** POSIX path relative to the remote workspace root (empty for the root). */
    readonly relativePath: string;
    /** Normalized WSL path under {@link cwd} for the same file or directory. */
    readonly remotePath: string;
}
/**
 * Map one local file/directory path under the remote-workspace placeholder
 * store to its remote WSL path. Paths outside the store (or the store itself)
 * return undefined so ordinary local workspaces keep their existing reader.
 *
 * @param store - absolute remote-workspace placeholder store.
 * @param localPath - local path a UI file surface wants to read.
 * @returns mapped metadata, or undefined for a non-remote path.
 * @throws {RemoteWorkspaceMarkerError} when the path is inside the store but
 *   its marker is missing, malformed or names another placeholder directory.
 */
export declare function mapRemoteWorkspaceLocalPath(store: string, localPath: string): Promise<RemoteWorkspaceFileLocation | undefined>;
/**
 * Synchronous counterpart of {@link mapRemoteWorkspaceLocalPath}. `spawn()` is
 * synchronous, so the subprocess router must identify a remote placeholder cwd
 * before it can return a live handle.
 *
 * @param store - absolute remote-workspace placeholder store.
 * @param localPath - local cwd a subprocess asks to start in.
 * @returns mapped metadata, or undefined outside the remote store.
 */
export declare function mapRemoteWorkspaceLocalPathSync(store: string, localPath: string): RemoteWorkspaceFileLocation | undefined;
/**
 * Read-only router from local placeholder paths to per-workspace WSL file
 * adapters. One adapter is cached per (host, remote cwd) pair.
 */
export declare class RemoteWorkspaceFilesRouter {
    private readonly execHosts;
    private readonly store;
    private readonly adapters;
    /**
     * @param execHosts - official execution-host registry.
     * @param store - absolute remote-workspace placeholder store.
     */
    constructor(execHosts: Pick<ExecHostRegistry, "define" | "handle">, store: string);
    /** @param localPath - local placeholder path. @returns mapping or undefined outside remote store. */
    resolve(localPath: string): Promise<RemoteWorkspaceFileLocation | undefined>;
    /** @param localDirectory - local placeholder directory path. @param signal - cancellation. */
    listDirectory(localDirectory: string, signal: AbortSignal): Promise<{
        path: string;
        entries: import("./exec-host-files.js").WslRemoteFilesEntry[];
        location: RemoteWorkspaceFileLocation;
    } | undefined>;
    /** @param localPath - local placeholder file or directory path. @param signal - cancellation. */
    statPath(localPath: string, signal: AbortSignal): Promise<{
        path: string;
        exists: boolean;
        type?: "file" | "directory" | "other";
        size?: number;
        version?: string;
        location: RemoteWorkspaceFileLocation;
    } | undefined>;
    /** @param localPath - local placeholder file or directory path. @param signal - cancellation. */
    lstatPath(localPath: string, signal: AbortSignal): Promise<{
        path: string;
        exists: boolean;
        type?: "file" | "directory" | "symlink" | "other";
        size?: number;
        version?: string;
        location: RemoteWorkspaceFileLocation;
    } | undefined>;
    /** @param localPath - local placeholder file path. @param options - byte cap and cancellation. */
    readText(localPath: string, options: {
        maxBytes: number;
        signal: AbortSignal;
    }): Promise<{
        kind: "text";
        path: string;
        text: string;
        location: RemoteWorkspaceFileLocation;
    } | {
        kind: "missing";
        path: string;
        location: RemoteWorkspaceFileLocation;
    } | {
        kind: "not-file";
        path: string;
        type: string;
        location: RemoteWorkspaceFileLocation;
    } | {
        kind: "too-large";
        path: string;
        size: number;
        location: RemoteWorkspaceFileLocation;
    } | undefined>;
    /** @param localPath - local placeholder file path. @param options - byte cap and cancellation. */
    readBytes(localPath: string, options: {
        maxBytes: number;
        signal: AbortSignal;
    }): Promise<{
        path: string;
        bytes: Uint8Array;
        location: RemoteWorkspaceFileLocation;
    } | undefined>;
    /** @param localPath - local placeholder file path. @param options - byte window and cancellation. */
    readByteRange(localPath: string, options: {
        offset: number;
        length: number;
        signal: AbortSignal;
    }): Promise<{
        path: string;
        bytes: Uint8Array;
        location: RemoteWorkspaceFileLocation;
    } | undefined>;
    /** Return or create the adapter matching one validated host + cwd. */
    private adapter;
}
