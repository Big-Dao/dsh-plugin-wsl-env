/**
 * Read-only WSL workspace file adapter over the official exec-host protocol.
 *
 * Uses only `ctx.execHosts.define` and the daemon-side `env.files` API that
 * exist in the supported rc.4 line, so file-tree/preview work can start before
 * the next upstream release exposes its host-side `ExecHostFiles` helper.
 * Every run is read-only and every request is contained under one validated
 * WSL-native workspace root.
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
    size: zod.ZodOptional<zod.ZodNumber>;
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
/** Simplified row of one remote directory listing. */
export type WslRemoteFilesEntry = zod.infer<typeof entrySchema>;
/** Result of reading a remote WSL text file for preview. */
export type WslRemoteTextResult = zod.infer<typeof textSchema>;
/**
 * Resolve a workspace-relative or absolute WSL path against a validated root
 * and refuse any path that escapes the root.
 *
 * @param workspaceRoot - WSL-native workspace root.
 * @param requested - absolute remote path or relative path below the root.
 * @returns normalized absolute WSL path inside the workspace.
 */
export declare function resolveWslWorkspaceFilePath(workspaceRoot: string, requested: string): string;
/** Read-only remote workspace files for one registered WSL execution host. */
export declare class WslRemoteWorkspaceFiles {
    readonly handle: ExecHostHandle;
    readonly workspaceRoot: string;
    private readonly listRun;
    private readonly statRun;
    private readonly lstatRun;
    private readonly textRun;
    private readonly bytesRun;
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
    }>;
    /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
    lstatPath(path: string, signal: AbortSignal): Promise<{
        path: string;
        exists: boolean;
        type?: "file" | "directory" | "symlink" | "other";
        size?: number;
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
}
export {};
