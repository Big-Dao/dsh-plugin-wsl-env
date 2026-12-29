/**
 * Read-only WSL workspace file adapter over the official exec-host protocol.
 *
 * File reads, metadata probes and byte windows go through the official
 * `ExecHostFiles` helper from `@deepseek-ai/dsh-fs-exec-host`, so they share
 * the rules of the local filesystem (`fileOperation` from
 * `@deepseek-ai/dsh-util-file-operations`): the same error codes, UTF-8 and
 * binary checks, version tokens, message bounds and cancellation. The adapter
 * adds the workspace boundary — a lexical check on the request path here and a
 * physical (`realpath`) check against the workspace root after the daemon
 * resolves it — plus the directory symlink flags and `runCommand` that the
 * helper does not expose.
 *
 * @module dsh-plugin-wsl-env/exec-host-files
 */
import { z as zod } from "zod";
import type { ExecHostHandle, ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
/** The registry slice the adapter needs; a fake registry may omit the connection limits. */
type ExecHostRegistryLike = Pick<ExecHostRegistry, "define" | "handle"> & {
    limits?: ExecHostRegistry["limits"];
};
declare const entrySchema: zod.ZodObject<{
    name: zod.ZodString;
    type: zod.ZodEnum<{
        file: "file";
        directory: "directory";
        other: "other";
    }>;
    symlink: zod.ZodOptional<zod.ZodBoolean>;
    size: zod.ZodOptional<zod.ZodNumber>;
    version: zod.ZodOptional<zod.ZodString>;
}, zod.core.$strip>;
declare const fingerprintSchema: zod.ZodObject<{
    path: zod.ZodString;
    exists: zod.ZodBoolean;
    type: zod.ZodOptional<zod.ZodEnum<{
        file: "file";
        directory: "directory";
        other: "other";
    }>>;
    fingerprint: zod.ZodString;
}, zod.core.$strip>;
/** Single-RPC watch metadata snapshot for a remote file or directory. */
export type WslRemoteWatchFingerprint = zod.infer<typeof fingerprintSchema>;
/** The connection's structured clone carries the bytes as a `Uint8Array`; no per-byte validation. */
declare const commandSchema: zod.ZodObject<{
    exitCode: zod.ZodNullable<zod.ZodNumber>;
    signal: zod.ZodNullable<zod.ZodString>;
    stdout: zod.ZodString;
    stderr: zod.ZodString;
    stdoutTruncated: zod.ZodBoolean;
    stderrTruncated: zod.ZodBoolean;
}, zod.core.$strip>;
/** Simplified row of one remote directory listing. */
export type WslRemoteFilesEntry = zod.infer<typeof entrySchema>;
/** Result of reading a remote WSL text file for preview. */
export type WslRemoteTextResult = {
    kind: "text";
    path: string;
    text: string;
} | {
    kind: "missing";
    path: string;
} | {
    kind: "not-file";
    path: string;
    type: string;
} | {
    kind: "too-large";
    path: string;
    size: number;
};
/** Collected read-only command facts for remote workspace searches. */
export type WslRemoteCommandResult = zod.infer<typeof commandSchema>;
/**
 * Resolve a workspace-relative or absolute WSL path against a validated root
 * and refuse any path that lexically escapes the root. A symlink inside the
 * root can still name a file outside it; every operation repeats the check on
 * the physical path the daemon resolves.
 *
 * @param workspaceRoot - WSL-native workspace root.
 * @param requested - absolute remote path or relative path below the root.
 * @returns normalized absolute WSL path inside the workspace.
 */
export declare function resolveWslWorkspaceFilePath(workspaceRoot: string, requested: string): string;
/**
 * Read-only remote workspace files for one registered WSL execution host.
 *
 * Reads and metadata go through `ExecHostFiles`; each operation first resolves
 * the requested path through the daemon and compares its physical target with
 * the workspace root's physical path, failing closed when a symlink resolves
 * outside the workspace. Listings still use one custom run so a link entry
 * keeps its `symlink` flag, and `runCommand` uses one custom run for the
 * search bridge.
 */
export declare class WslRemoteWorkspaceFiles {
    readonly handle: ExecHostHandle;
    readonly workspaceRoot: string;
    private readonly files;
    private readonly listRun;
    private readonly fingerprintRun;
    private readonly commandRun;
    private physicalRoot;
    private physicalRootPending;
    /**
     * @param execHosts - official execution-host registry.
     * @param handleName - registered WSL execution-host handle.
     * @param workspaceRoot - WSL-native workspace root on that host.
     */
    constructor(execHosts: ExecHostRegistryLike, handleName: string, workspaceRoot: string);
    /**
     * @param verb - the operation named in abort diagnostics.
     * @param signal - caller cancellation.
     * @returns the abort refusal.
     */
    private abortError;
    /**
     * Run one operation, turning an abort that lands before or during it into
     * the peer's `FS_ABORTED` refusal (the registry itself may throw a bare
     * `AbortError` for an already-aborted signal).
     *
     * @param verb - the operation verb.
     * @param signal - cancellation signal.
     * @param run - the operation body.
     * @returns the operation's result.
     */
    private guarded;
    /**
     * The physical workspace root the daemon resolves for this workspace.
     *
     * @param verb - the operation named in a failure diagnostic.
     * @param path - the requested path named in a failure diagnostic.
     * @param signal - caller cancellation.
     * @returns the physical workspace root.
     */
    private rootPath;
    /**
     * Resolve one lexical path and refuse a physical target outside the
     * workspace root.
     *
     * @param path - remote absolute or workspace-relative path.
     * @param signal - cancellation.
     * @param verb - the operation verb for diagnostics.
     * @returns the normalized request path, resolved target and physical path.
     */
    private contained;
    /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
    listDirectory(path: string, signal: AbortSignal): Promise<{
        path: string;
        entries: WslRemoteFilesEntry[];
    }>;
    /**
     * Capture a compact metadata fingerprint for a remote file or directory in
     * one daemon RPC (used by the Layer B watch polling fallback).
     *
     * @param path - remote absolute or workspace-relative path.
     * @param signal - cancellation.
     */
    watchFingerprint(path: string, signal: AbortSignal): Promise<WslRemoteWatchFingerprint>;
    /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
    statPath(path: string, signal: AbortSignal): Promise<{
        path: string;
        exists: boolean;
        type?: "file" | "directory" | "other";
        size?: number;
        version?: string;
    }>;
    /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
    lstatPath(path: string, signal: AbortSignal): Promise<{
        path: string;
        exists: boolean;
        type?: "file" | "directory" | "symlink" | "other";
        size?: number;
        version?: string;
    }>;
    /** @param path - remote absolute or workspace-relative path. @param options - byte cap and cancellation. */
    readText(path: string, options: {
        maxBytes: number;
        signal: AbortSignal;
    }): Promise<WslRemoteTextResult>;
    /** @param path - remote absolute or workspace-relative path. @param options - byte cap and cancellation. */
    readBytes(path: string, options: {
        maxBytes: number;
        signal: AbortSignal;
    }): Promise<{
        path: string;
        bytes: Uint8Array;
    }>;
    /**
     * Read one byte window `[offset, offset + length)` of a remote regular file
     * without reading the whole file or failing `FS_TOO_LARGE` on a large file.
     * The window is clamped at EOF and empty when `offset` is at or past EOF.
     *
     * @param path - remote absolute or workspace-relative path.
     * @param options - window offset, length and cancellation.
     */
    readByteRange(path: string, options: {
        offset: number;
        length: number;
        signal: AbortSignal;
    }): Promise<{
        path: string;
        bytes: Uint8Array;
    }>;
    /**
     * Run one read-only command inside this workspace root (used by the
     * workspace-files ripgrep search bridge).
     *
     * @param argv - program and arguments inside the WSL distro.
     * @param cwd - absolute or workspace-relative remote working directory.
     * @param options - cancellation.
     * @returns collected daemon output and exit facts.
     */
    runCommand(argv: readonly string[], cwd: string, options: {
        signal: AbortSignal;
    }): Promise<WslRemoteCommandResult>;
}
export {};
