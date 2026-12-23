/**
 * Read-only WSL workspace file adapter over the official exec-host protocol.
 *
 * Uses `ctx.execHosts.define` and the daemon-side `env.files` API available in
 * rc.4. rc.4 also ships an `ExecHostFiles` helper package (not installed in
 * this plugin's dev graph); this adapter keeps the narrower read-only,
 * workspace-contained surface and a zero-extra-peer implementation.
 * Every run is read-only and every request is contained under one validated
 * WSL-native workspace root — lexically on the origin, and again on the
 * daemon by the physical path, because a symlink inside the root can name a
 * file outside it and the daemon's read-only policy fences writes only.
 *
 * @module dsh-plugin-wsl-env/exec-host-files
 */
import { z as zod } from "zod";
import type { ExecHostHandle, ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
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
declare const textSchema: zod.ZodUnion<readonly [zod.ZodObject<{
    kind: zod.ZodLiteral<"text">;
    path: zod.ZodString;
    text: zod.ZodString;
}, zod.core.$strip>, zod.ZodObject<{
    kind: zod.ZodLiteral<"missing">;
    path: zod.ZodString;
}, zod.core.$strip>, zod.ZodObject<{
    kind: zod.ZodLiteral<"not-file">;
    path: zod.ZodString;
    type: zod.ZodString;
}, zod.core.$strip>, zod.ZodObject<{
    kind: zod.ZodLiteral<"too-large">;
    path: zod.ZodString;
    size: zod.ZodNumber;
}, zod.core.$strip>]>;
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
export type WslRemoteTextResult = zod.infer<typeof textSchema>;
/** Collected read-only command facts for remote workspace searches. */
export type WslRemoteCommandResult = zod.infer<typeof commandSchema>;
/**
 * Resolve a workspace-relative or absolute WSL path against a validated root
 * and refuse any path that lexically escapes the root. A symlink inside the
 * root can still name a file outside it; every daemon-side run of
 * {@link WslRemoteWorkspaceFiles} repeats the check on the physical path.
 *
 * @param workspaceRoot - WSL-native workspace root.
 * @param requested - absolute remote path or relative path below the root.
 * @returns normalized absolute WSL path inside the workspace.
 */
export declare function resolveWslWorkspaceFilePath(workspaceRoot: string, requested: string): string;
/**
 * Read-only remote workspace files for one registered WSL execution host.
 *
 * Each run carries the validated `root` and repeats a physical containment
 * guard: the registry serializes a run's function source into a `vm` context
 * on the daemon, where no module closure or helper is reachable, so the guard
 * is spelled out in every run. `env.files.resolve` reports physical
 * (`realpath`) target keys, which are compared against the physical root; an
 * unresolvable root or a target outside it fails closed as `FS_IO_ERROR`.
 */
export declare class WslRemoteWorkspaceFiles {
    readonly handle: ExecHostHandle;
    readonly workspaceRoot: string;
    private readonly listRun;
    private readonly statRun;
    private readonly lstatRun;
    private readonly textRun;
    private readonly bytesRun;
    private readonly rangeRun;
    private readonly commandRun;
    /**
     * @param execHosts - official execution-host registry.
     * @param handleName - registered WSL execution-host handle.
     * @param workspaceRoot - WSL-native workspace root on that host.
     */
    constructor(execHosts: Pick<ExecHostRegistry, "define" | "handle">, handleName: string, workspaceRoot: string);
    /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
    listDirectory(path: string, signal: AbortSignal): Promise<{
        path: string;
        entries: WslRemoteFilesEntry[];
    }>;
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
