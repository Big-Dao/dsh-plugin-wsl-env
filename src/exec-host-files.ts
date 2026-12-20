/**
 * Read-only WSL workspace file adapter over the official exec-host protocol.
 *
 * Uses `ctx.execHosts.define` and the daemon-side `env.files` API available in
 * rc.4. rc.4 also ships an `ExecHostFiles` helper package (not installed in
 * this plugin's dev graph); this adapter keeps the narrower read-only,
 * workspace-contained surface and a zero-extra-peer implementation.
 * Every run is read-only and every request is contained under one validated
 * WSL-native workspace root.
 *
 * @module dsh-plugin-wsl-env/exec-host-files
 */

import { posix } from "node:path";
import { z as zod } from "zod";
import type { ExecHostHandle, ExecHostRegistry, ExecHostRunner } from "@deepseek-ai/dsh-exec-host";
import { normalizeWslNativeDirectoryPath } from "./exec-host-workspace.js";
import { isPosixAbsolute, linuxPathContains } from "./paths.js";

const entrySchema = zod.object({
  name: zod.string(),
  type: zod.enum(["file", "directory", "other"]),
  size: zod.number().optional(),
  version: zod.string().optional(),
});

const listingSchema = zod.object({
  path: zod.string(),
  entries: zod.array(entrySchema),
});

const statSchema = zod.object({
  path: zod.string(),
  exists: zod.boolean(),
  type: zod.enum(["file", "directory", "other"]).optional(),
  size: zod.number().optional(),
  version: zod.string().optional(),
});

const pathInfoSchema = zod.object({
  path: zod.string(),
  exists: zod.boolean(),
  type: zod.enum(["file", "directory", "symlink", "other"]).optional(),
  size: zod.number().optional(),
  version: zod.string().optional(),
});

const textSchema = zod.union([
  zod.object({ kind: zod.literal("text"), path: zod.string(), text: zod.string() }),
  zod.object({ kind: zod.literal("missing"), path: zod.string() }),
  zod.object({ kind: zod.literal("not-file"), path: zod.string(), type: zod.string() }),
  zod.object({ kind: zod.literal("too-large"), path: zod.string(), size: zod.number() }),
]);

const bytesSchema = zod.object({
  path: zod.string(),
  bytes: zod.array(zod.number().int().min(0).max(255)),
});

const commandSchema = zod.object({
  exitCode: zod.number().nullable(),
  signal: zod.string().nullable(),
  stdout: zod.string(),
  stderr: zod.string(),
  stdoutTruncated: zod.boolean(),
  stderrTruncated: zod.boolean(),
});

/** Simplified row of one remote directory listing. */
export type WslRemoteFilesEntry = zod.infer<typeof entrySchema>;

/** Result of reading a remote WSL text file for preview. */
export type WslRemoteTextResult = zod.infer<typeof textSchema>;

/** Collected read-only command facts for remote workspace searches. */
export type WslRemoteCommandResult = zod.infer<typeof commandSchema>;

/**
 * Resolve a workspace-relative or absolute WSL path against a validated root
 * and refuse any path that escapes the root.
 *
 * @param workspaceRoot - WSL-native workspace root.
 * @param requested - absolute remote path or relative path below the root.
 * @returns normalized absolute WSL path inside the workspace.
 */
export function resolveWslWorkspaceFilePath(workspaceRoot: string, requested: string): string {
  const root = normalizeWslNativeDirectoryPath(workspaceRoot, "", "workspaceRoot");
  if (root === undefined) throw new RangeError("exec-host-files: workspaceRoot is required");
  if (requested.includes("\0")) throw new RangeError("exec-host-files: path contains NUL");
  const candidate = isPosixAbsolute(requested) ? posix.normalize(requested) : posix.normalize(posix.join(root, requested));
  if (!isPosixAbsolute(candidate) || !linuxPathContains(candidate, root)) {
    throw new RangeError(`exec-host-files: path ${JSON.stringify(requested)} escapes workspace ${JSON.stringify(root)}`);
  }
  return candidate;
}

/** Read-only remote workspace files for one registered WSL execution host. */
export class WslRemoteWorkspaceFiles {
  readonly handle: ExecHostHandle;
  readonly workspaceRoot: string;
  private readonly listRun: ExecHostRunner<{ path: string }, { path: string; entries: WslRemoteFilesEntry[] }>;
  private readonly statRun: ExecHostRunner<{ path: string }, { path: string; exists: boolean; type?: "file" | "directory" | "other"; size?: number; version?: string }>;
  private readonly lstatRun: ExecHostRunner<{ path: string }, { path: string; exists: boolean; type?: "file" | "directory" | "symlink" | "other"; size?: number; version?: string }>;
  private readonly textRun: ExecHostRunner<{ path: string; maxBytes: number }, WslRemoteTextResult>;
  private readonly bytesRun: ExecHostRunner<{ path: string; maxBytes: number }, { path: string; bytes: number[] }>;
  private readonly commandRun: ExecHostRunner<{ argv: string[]; cwd: string }, WslRemoteCommandResult>;

  /**
   * @param execHosts - official execution-host registry.
   * @param handleName - registered WSL execution-host handle.
   * @param workspaceRoot - WSL-native workspace root on that host.
   */
  constructor(execHosts: Pick<ExecHostRegistry, "define" | "handle">, handleName: string, workspaceRoot: string) {
    const root = normalizeWslNativeDirectoryPath(workspaceRoot, "", "workspaceRoot");
    if (root === undefined) throw new RangeError("exec-host-files: workspaceRoot is required");
    this.handle = execHosts.handle(handleName);
    this.workspaceRoot = root;
    this.listRun = execHosts.define(async ({ path }, env) => {
      const target = await env.files.resolve(path, { signal: env.signal });
      const entries = await env.files.listDir(target, env.signal);
      return {
        path: env.files.processPath(target),
        entries: entries.map((entry) => ({
          name: entry.name,
          type: entry.type,
          ...(entry.size === undefined ? {} : { size: entry.size }),
          ...(entry.version === undefined ? {} : { version: String(entry.version) }),
        })),
      };
    }, { result: listingSchema });
    this.statRun = execHosts.define(async ({ path }, env) => {
      const target = await env.files.resolve(path, { signal: env.signal });
      const info = await env.files.stat(target, env.signal);
      if (info === undefined) return { path: env.files.processPath(target), exists: false };
      return {
        path: env.files.processPath(target),
        exists: true,
        type: info.type,
        ...(info.size === undefined ? {} : { size: info.size }),
        ...(info.version === undefined ? {} : { version: String(info.version) }),
      };
    }, { result: statSchema });
    this.lstatRun = execHosts.define(async ({ path }, env) => {
      const info = await env.files.lstat(path, undefined, env.signal);
      if (info === undefined) return { path, exists: false };
      return {
        path,
        exists: true,
        type: info.type,
        ...(info.size === undefined ? {} : { size: info.size }),
        ...(info.version === undefined ? {} : { version: String(info.version) }),
      };
    }, { result: pathInfoSchema });
    this.textRun = execHosts.define(async ({ path, maxBytes }, env) => {
      const target = await env.files.resolve(path, { signal: env.signal });
      const canonical = env.files.processPath(target);
      const info = await env.files.stat(target, env.signal);
      if (info === undefined) return { kind: "missing" as const, path: canonical };
      if (info.type !== "file") return { kind: "not-file" as const, path: canonical, type: info.type };
      if (info.size !== undefined && info.size > maxBytes) return { kind: "too-large" as const, path: canonical, size: info.size };
      return { kind: "text" as const, path: canonical, text: await env.files.readText(target, env.signal) };
    }, { result: textSchema });
    this.bytesRun = execHosts.define(async ({ path, maxBytes }, env) => {
      const target = await env.files.resolve(path, { signal: env.signal });
      const bytes = await env.files.readBytes(target, env.signal, maxBytes);
      return { path: env.files.processPath(target), bytes: Array.from(bytes) };
    }, { result: bytesSchema });
    this.commandRun = execHosts.define(async ({ argv, cwd }, env) => {
      const result = await env.exec(argv, { cwd });
      return {
        exitCode: result.exitCode,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
        stdoutTruncated: result.stdoutTruncated,
        stderrTruncated: result.stderrTruncated,
      };
    }, { result: commandSchema });
  }

  /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
  async listDirectory(path: string, signal: AbortSignal): Promise<{ path: string; entries: WslRemoteFilesEntry[] }> {
    return this.listRun(this.handle, { path: resolveWslWorkspaceFilePath(this.workspaceRoot, path) }, {
      signal,
      sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
    });
  }

  /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
  async statPath(path: string, signal: AbortSignal): Promise<{ path: string; exists: boolean; type?: "file" | "directory" | "other"; size?: number; version?: string }> {
    return this.statRun(this.handle, { path: resolveWslWorkspaceFilePath(this.workspaceRoot, path) }, {
      signal,
      sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
    });
  }

  /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
  async lstatPath(path: string, signal: AbortSignal): Promise<{ path: string; exists: boolean; type?: "file" | "directory" | "symlink" | "other"; size?: number; version?: string }> {
    return this.lstatRun(this.handle, { path: resolveWslWorkspaceFilePath(this.workspaceRoot, path) }, {
      signal,
      sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
    });
  }

  /** @param path - remote absolute or workspace-relative path. @param options - byte cap and cancellation. */
  async readText(path: string, options: { maxBytes: number; signal: AbortSignal }): Promise<WslRemoteTextResult> {
    return this.textRun(this.handle, { path: resolveWslWorkspaceFilePath(this.workspaceRoot, path), maxBytes: options.maxBytes }, {
      signal: options.signal,
      sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
    });
  }

  /** @param path - remote absolute or workspace-relative path. @param options - byte cap and cancellation. */
  async readBytes(path: string, options: { maxBytes: number; signal: AbortSignal }): Promise<{ path: string; bytes: Uint8Array }> {
    const result = await this.bytesRun(this.handle, { path: resolveWslWorkspaceFilePath(this.workspaceRoot, path), maxBytes: options.maxBytes }, {
      signal: options.signal,
      sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
    });
    return { path: result.path, bytes: Uint8Array.from(result.bytes) };
  }

  /**
   * Run one read-only command inside this workspace root (used by the
   * workspace-files ripgrep search bridge).
   *
   * @param argv - program and arguments inside the WSL distro.
   * @param cwd - absolute or workspace-relative remote working directory.
   * @param options - cancellation.
   * @returns collected daemon output and exit facts.
   */
  async runCommand(argv: readonly string[], cwd: string, options: { signal: AbortSignal }): Promise<WslRemoteCommandResult> {
    if (argv.length === 0 || argv.some((part) => typeof part !== "string" || part.includes("\0"))) {
      throw new RangeError("exec-host-files: command argv must be non-empty NUL-free strings");
    }
    const remoteCwd = resolveWslWorkspaceFilePath(this.workspaceRoot, cwd);
    return this.commandRun(this.handle, { argv: [...argv], cwd: remoteCwd }, {
      signal: options.signal,
      sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
    });
  }
}
