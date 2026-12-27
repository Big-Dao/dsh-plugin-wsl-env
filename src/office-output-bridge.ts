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

import { win32 } from "node:path";
import { z as zod } from "zod";
import type { ExecHostHandle, ExecHostRegistry, ExecHostRunner } from "@deepseek-ai/dsh-exec-host";
import { isWslUnc, windowsToLinuxMount } from "./paths.js";

/** Office tools whose result carries a Windows temporary output path. */
export const WSL_OFFICE_OUTPUT_TOOLS: ReadonlySet<string> = new Set([
  "document_convert",
  "document_recalculate",
]);

/** Result of one Office file tool after the WSL mapping. */
export type OfficeOutputResult = Record<string, unknown> & { file: string };

/** Structured bridge failure with a stable code for tests and callers. */
export class OfficeOutputBridgeError extends Error {
  readonly code: string;

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OfficeOutputBridgeError";
    this.code = code;
  }
}

/**
 * Whether a value is a Windows drive-letter path (`C:\...` or `C:/...`).
 *
 * @param value - candidate path.
 * @returns true for a drive-letter absolute path.
 */
export function isWindowsDrivePath(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z]:[\\/]/u.test(value);
}

/**
 * Whether a model-supplied Office input names an explicit host path that a WSL
 * session must not read: a Windows drive path or a non-WSL UNC share.
 *
 * @param value - raw tool input.
 * @returns true when the input is an explicit Windows host path.
 */
export function isExplicitHostInputPath(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  if (isWslUnc(value)) return false;
  return isWindowsDrivePath(value) || /^[\\/]{2}/u.test(value);
}

/**
 * Return the `/mnt/<drive>` bucket for a Linux path, or undefined when the
 * path is not a Windows interop mount path. The lower-case drive letter is
 * used to compare against the output file's drive.
 *
 * @param value - candidate Linux path.
 * @returns lower-case drive letter, or undefined.
 */
export function interopMountDrive(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^\/mnt\/([A-Za-z])(?:\/|$)/u.exec(value);
  return match?.[1] === undefined ? undefined : match[1].toLowerCase();
}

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
export function officeOutputContains(outputDirectory: unknown, file: unknown): boolean {
  if (!isWindowsDrivePath(outputDirectory) || !isWindowsDrivePath(file)) return false;
  const root = win32.normalize(outputDirectory).replace(/[\\/]+$/u, "").toLowerCase();
  const target = win32.normalize(file).replace(/[\\/]+$/u, "").toLowerCase();
  if (root.length === 0 || target === root) return false;
  const relative = win32.relative(root, target);
  return relative.length > 0
    && !relative.startsWith("..")
    && !win32.isAbsolute(relative);
}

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
export function mapOfficeOutputForWsl<T extends Record<string, unknown>>(
  result: T,
  outputDirectory: unknown,
): T & { file: string } {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    throw new OfficeOutputBridgeError("cannot expose the Office result: it is not an object", "OFFICE_OUTPUT_INVALID");
  }
  const file = (result as Record<string, unknown>).file;
  if (!isWindowsDrivePath(file)) {
    throw new OfficeOutputBridgeError(
      "cannot expose the Office result in this WSL session: the temporary output is not on a Windows drive path",
      "OFFICE_OUTPUT_UNMAPPABLE",
    );
  }
  if (!officeOutputContains(outputDirectory, file)) {
    throw new OfficeOutputBridgeError(
      "refusing to expose an Office output path outside the officeKit output directory",
      "OFFICE_OUTPUT_OUTSIDE_STORE",
    );
  }
  const linuxPath = windowsToLinuxMount(file);
  if (linuxPath === undefined) {
    throw new OfficeOutputBridgeError(
      "cannot expose the Office result in this WSL session: the Windows output path cannot be mapped to /mnt",
      "OFFICE_OUTPUT_UNMAPPABLE",
    );
  }
  return { ...result, file: linuxPath };
}

const visibilitySchema = zod.object({
  visible: zod.boolean(),
  type: zod.enum(["file", "directory", "other", "missing", "unreadable"]).optional(),
  size: zod.number().optional(),
  code: zod.string().optional(),
});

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
export function createOfficePathProbe(
  execHosts: Pick<ExecHostRegistry, "define" | "handle">,
  handleName: string,
): OfficePathProbe {
  const handle: ExecHostHandle = execHosts.handle(handleName);
  const run: ExecHostRunner<{ path: string }, OfficePathVisibility> = execHosts.define(
    async ({ path }: { path: string }, env) => {
      try {
        const info = await env.fs.stat(path);
        if (!info.isFile()) {
          return { visible: false, type: info.isDirectory() ? "directory" as const : "other" as const };
        }
        return { visible: true, type: "file" as const, size: info.size };
      } catch (error) {
        const code = error !== null && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : "UNREADABLE";
        return code === "ENOENT" || code === "ENOTDIR"
          ? { visible: false, type: "missing" as const, code }
          : { visible: false, type: "unreadable" as const, code };
      }
    },
    { result: visibilitySchema },
  );
  return async (linuxPath: string, signal?: AbortSignal): Promise<OfficePathVisibility> => {
    try {
      return await run(handle, { path: linuxPath }, { signal: signal ?? new AbortController().signal });
    } catch {
      return { visible: false, type: "unreadable", code: "EXEC_HOST_UNAVAILABLE" };
    }
  };
}

/** Human-readable failure for an output hidden from the confined WSL view. */
export function hiddenOfficeOutputMessage(toolName: string): string {
  return `${toolName} produced an Office output that this WSL session cannot read: the Windows drive is hidden or unreadable in the confined WSL environment (check maskWindowsDrive / interopVisibility). Use Layer A (preset-wsl) or a local-host Session for this operation.`;
}

/** Human-readable failure for an explicit Windows host input in a WSL session. */
export function hostInputDeniedMessage(toolName: string): string {
  return `${toolName} cannot read an explicit Windows host path from a WSL execution-host session; pass a workspace-relative or POSIX path inside the WSL workspace.`;
}
