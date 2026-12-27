/**
 * WSL bridge for the upstream Office file tools (`document_convert` and
 * `document_recalculate`).
 *
 * The upstream `officeKit` runs on the Windows host and writes each converted
 * or recalculated file under its private `outputDirectory`, returning that
 * Windows host path to the model. A WSL execution-host session cannot use the
 * drive-letter spelling with its confined shell, so this bridge rewrites the
 * result to `/mnt/<drive>/...` only when:
 * - the result's `file` lies inside the configured Office output directory;
 * - the source input is not an explicit Windows host path;
 * - the daemon actually sees the mounted file as a readable regular file
 *   (which fails closed when the deployment masks Windows drives).
 *
 * Anything else throws: callers never receive a Windows path from a WSL
 * session and never silently fall back to the host filesystem.
 *
 * @module dsh-plugin-wsl-env/office-output-bridge
 */
import type { ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
/** Office tools whose result carries a Windows temporary output path. */
export declare const WSL_OFFICE_OUTPUT_TOOLS: ReadonlySet<string>;
/** Result of one Office file tool after the WSL mapping. */
export type OfficeOutputResult = Record<string, unknown> & {
    file: string;
};
/** Structured bridge failure with a stable code for tests and callers. */
export declare class OfficeOutputBridgeError extends Error {
    readonly code: string;
    constructor(message: string, code: string, options?: ErrorOptions);
}
/**
 * Whether a value is a Windows drive-letter path (`C:\...` or `C:/...`).
 *
 * @param value - candidate path.
 * @returns true for a drive-letter absolute path.
 */
export declare function isWindowsDrivePath(value: unknown): value is string;
/**
 * Whether a model-supplied Office input names an explicit host path that a WSL
 * session must not read: a Windows drive path or a non-WSL UNC share.
 *
 * @param value - raw tool input.
 * @returns true when the input is an explicit Windows host path.
 */
export declare function isExplicitHostInputPath(value: unknown): boolean;
/**
 * Return the `/mnt/<drive>` bucket for a Linux path, or undefined when the
 * path is not a Windows interop mount path. The lower-case drive letter is
 * used to compare against the output file's drive.
 *
 * @param value - candidate Linux path.
 * @returns lower-case drive letter, or undefined.
 */
export declare function interopMountDrive(value: unknown): string | undefined;
/**
 * Whether `file` is strictly inside `outputDirectory`, comparing Windows drive
 * paths case-insensitively and after normalization. Both paths must be drive
 * absolute paths; a UNC or POSIX directory is not accepted as an output store
 * for a WSL session.
 *
 * @param outputDirectory - configured Office output directory.
 * @param file - result file path.
 * @returns true when the file is inside the directory.
 */
export declare function officeOutputContains(outputDirectory: unknown, file: unknown): boolean;
/**
 * Rewrite one Office file result's `file` field from a Windows path inside the
 * Office output directory to its WSL interop mount spelling.
 *
 * @param result - normalized result returned by upstream `document_convert` or
 *   `document_recalculate`.
 * @param outputDirectory - the live OfficeKit `outputDirectory`.
 * @returns a shallow copy with `file` mapped to `/mnt/<drive>/...`.
 * @throws {OfficeOutputBridgeError} when the result does not name a regular
 *   output inside the output directory or cannot be mapped.
 */
export declare function mapOfficeOutputForWsl<T extends Record<string, unknown>>(result: T, outputDirectory: unknown): T & {
    file: string;
};
/** Whether one WSL daemon path is a readable regular file. */
export interface OfficePathVisibility {
    readonly visible: boolean;
    readonly type?: "file" | "directory" | "other" | "missing" | "unreadable";
    readonly size?: number;
    readonly code?: string;
}
/** Probes one WSL path through the execution-host daemon. */
export type OfficePathProbe = (linuxPath: string, signal?: AbortSignal) => Promise<OfficePathVisibility>;
/**
 * Create a read-only visibility probe over the WSL execution-host daemon.
 *
 * The daemon itself runs inside the deployment's bwrap profile, so a masked
 * Windows drive is invisible here exactly as it is to the model's shell. The
 * remote function only calls `env.fs.stat` and classifies the failure; it
 * reads no content and performs no writes.
 *
 * @param execHosts - official execution-host registry.
 * @param handleName - registered WSL handle (e.g. `wsl-ubuntu`).
 * @returns a probe for `/mnt/<drive>/...` paths.
 */
export declare function createOfficePathProbe(execHosts: Pick<ExecHostRegistry, "define" | "handle">, handleName: string): OfficePathProbe;
/** Human-readable failure for an output hidden from the confined WSL view. */
export declare function hiddenOfficeOutputMessage(toolName: string): string;
/** Human-readable failure for an explicit Windows host input in a WSL session. */
export declare function hostInputDeniedMessage(toolName: string): string;
